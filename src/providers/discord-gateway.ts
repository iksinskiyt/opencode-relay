import type { Logger } from "pino"
import WebSocket from "ws"
import { CATEGORIES } from "../envelope.js"
import { retryDelayMs } from "../retry.js"
import type { DiscordMessage } from "./discord.js"

const API = "https://discord.com/api/v10"
const GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json"
/** GUILDS (1) + GUILD_MESSAGES (512) + DIRECT_MESSAGES (4096) + MESSAGE_CONTENT (32768). */
export const GATEWAY_INTENTS = 1 | 512 | 4096 | 32768
/** Close 4000-mid: the documented "session is a zombie" reason when a heartbeat is not acked. */
const ZOMBIE = 4000
/**
 * Auth and sharding failures: reconnecting cannot fix them, so REST polling takes over for good.
 * 4014 ("disallowed intents") is not here: flipping the portal intent clears it, so it keeps
 * retrying (with the growing backoff) and recovers live instead of needing a host restart.
 */
const FATAL = new Set([4004, 4010, 4011, 4012, 4013])
const EPHEMERAL = 64
const DEFAULT_HEARTBEAT_MS = 41_250
/** A failed command PUT is retried on its own: REST never needs the gateway. */
const REGISTER_RETRY_MS = 60_000

/** Error object to a loggable message: pino drops `Error` fields, so `{ error }` prints `{}`. */
export const errText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** A 429 waits Discord's window; anything else waits the default interval. */
const registerDelayMs = (error: unknown): number =>
  error instanceof RateLimitedError ? error.delayMs : REGISTER_RETRY_MS

/** Why Discord (or the socket) closed the gateway: what `/relay status` and doctor report. */
export interface GatewayClose {
  readonly code: number
  /** Discord's own close text when it sent one, e.g. "Disallowed intent(s)". */
  readonly reason?: string
}

/** One line per close code, so a status line says what to fix instead of only a number. */
const CLOSE_HINTS: Readonly<Record<number, string>> = {
  4000: "unknown error, check the plugin log",
  4001: "unknown opcode, gateway client out of date",
  4002: "decode error, malformed payload",
  4003: "not authenticated, IDENTIFY before HELLO",
  4004: "authentication failed, the bot token is wrong or was reset",
  4005: "already authenticated",
  4007: "invalid sequence, the resume state is stale",
  4008: "rate limited, too many IDENTIFY attempts",
  4009: "session timed out",
  4010: "invalid shard",
  4011: "sharding required, the bot is in too many guilds",
  4012: "invalid API version",
  4013: "invalid intents, the requested intents are rejected",
  4014: "disallowed intents, enable MESSAGE_CONTENT in the Discord developer portal",
}

/** `4014 Disallowed intent(s) - disallowed intents, enable MESSAGE_CONTENT ...` */
export function closeHint({ code, reason }: GatewayClose): string {
  const hint = CLOSE_HINTS[code] ?? "unknown close code, check the plugin log"
  return `${code}${reason === undefined || reason === "" ? "" : ` ${reason}`} - ${hint}`
}

/** The slice of the socket API the gateway uses; tests supply their own. */
export interface GatewaySocket {
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: ((event: { code: number; reason?: string }) => void) | null
  onerror: ((event: unknown) => void) | null
  send(data: string): void
  close(code?: number, reason?: string): void
}

/** One option of a slash command; a subcommand carries its own options nested. */
export interface DiscordOption {
  readonly name?: string
  readonly value?: unknown
  readonly options?: readonly DiscordOption[]
}

/** The fields of an INTERACTION_CREATE payload this relay reads. */
export interface DiscordInteraction {
  readonly id: string
  readonly type: number
  readonly token: string
  readonly channel_id?: string
  readonly member?: { readonly user?: { readonly id?: string } }
  readonly user?: { readonly id?: string }
  readonly data?: {
    readonly name?: string
    readonly custom_id?: string
    /** Chosen values of a select menu. */
    readonly values?: readonly string[]
    readonly options?: readonly DiscordOption[]
  }
}

interface Payload {
  readonly op: number
  readonly d?: unknown
  readonly s?: number | null
  readonly t?: string | null
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined

const textOf = (value: unknown, key: string): string | undefined => {
  const field = record(value)?.[key]
  return typeof field === "string" && field !== "" ? field : undefined
}

const numberOf = (value: unknown, key: string): number | undefined => {
  const field = record(value)?.[key]
  return typeof field === "number" ? field : undefined
}

/** Subcommands the slash command mirrors; anything else answers with the usage text. */
export const RELAY_SUBCOMMANDS = [
  "status",
  "sessions",
  "select",
  "inspect",
  "notifications",
  "model",
  "pair",
  "unpair",
  "invite",
  "group",
  "send",
  "missed",
  "help",
]

/** Subcommand -> how its options become the words `/relay` parses: [option name, prefix word]. */
const SUB_OPTIONS: Readonly<Record<string, readonly (readonly [string, string?])[]>> = {
  select: [["session"]],
  inspect: [["session"]],
  // `mode`/`preset` read as "<key> <value>"; a category change carries its own two words
  notifications: [["mode", "mode"], ["preset", "preset"], ["change"]],
  // Discord option names must be lowercase: the slash payload carries provider_id/model_id and
  // interactionText maps them back to the typed `relay model <provider> <model>` words
  model: [["provider_id"], ["model_id"]],
  // path and caption are free text: the relay rejoins the words it finds a file for
  send: [["path"], ["caption"]],
  missed: [["count"]],
  pair: [["provider"]],
  unpair: [["provider"]],
  invite: [["provider"]],
}

/** Button custom_id -> the answer the typed path already understands. */
export const BUTTON_ANSWERS: Readonly<Record<string, string>> = {
  "relay:once": "once",
  "relay:always": "always",
  "relay:reject": "reject",
}

/**
 * A slash invocation as the text `/relay` parses, so interactions and typed commands share one
 * handler. Undefined means "not a subcommand we know": the caller answers with the usage list.
 */
export function interactionText(interaction: DiscordInteraction): string | undefined {
  if (interaction.type !== 2) return undefined
  const top = interaction.data?.name
  // a real payload names `/relay` on top and the subcommand in its first option
  const sub = top === "relay" ? interaction.data?.options?.[0] : undefined
  const name = sub?.name ?? top
  if (name === undefined || !RELAY_SUBCOMMANDS.includes(name)) return undefined
  const given = sub?.options ?? interaction.data?.options ?? []
  const args = (SUB_OPTIONS[name] ?? []).flatMap(([key, prefix]) => {
    const value = given.find((entry) => entry.name === key)?.value
    if (typeof value !== "string" || value === "") return []
    return prefix === undefined ? value.split(/\s+/) : [prefix, value]
  })
  return ["/relay", name, ...args].join(" ")
}

/** A button click as the answer text, or undefined for a component we do not own. */
export function componentText(interaction: DiscordInteraction): string | undefined {
  if (interaction.type !== 3) return undefined
  const customID = interaction.data?.custom_id
  return customID === undefined ? undefined : BUTTON_ANSWERS[customID]
}

/**
 * A question component as the typed answer it stands for: `fieldKey: value`, which is what the form
 * reply parser already reads. A button carries its option value after the field key; a select
 * carries its choice in `values` (comma-joined for a multiselect). Cancel is its own id.
 */
export function questionAnswer(interaction: DiscordInteraction): string | undefined {
  if (interaction.type !== 3) return undefined
  const customID = interaction.data?.custom_id
  if (customID === undefined || !customID.startsWith("q:")) return undefined
  if (customID === "q:cancel") return "cancel"
  const parts = customID.split(":")
  const fieldKey = parts[2] ?? ""
  if (fieldKey === "") return undefined
  const pinned = parts.slice(3).join(":")
  const selected = interaction.data?.values ?? []
  const values = selected.length > 0 ? selected : pinned === "" ? [] : [pinned]
  return values.length === 0 ? undefined : `${fieldKey}: ${values.join(", ")}`
}

/** The user who clicked or invoked; guild interactions carry it under `member`. */
export function interactionUserID(interaction: DiscordInteraction): string | undefined {
  return interaction.member?.user?.id ?? interaction.user?.id
}

/**
 * Discord wants `{name, value}` choices for a closed value set; the value is what `/relay` parses.
 * `name` is only the picker label and must match `^[a-z0-9_-]{1,32}$` — spaces and capitals there
 * fail the PUT with 400 — so labels are slugified while the value stays the typed words.
 */
const slug = (value: string): string => {
  const base = value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
  return base === "" ? "x" : base
}

const choiceSet = (values: readonly string[]): unknown[] => {
  const seen = new Set<string>()
  return values.map((value) => {
    let name = slug(value)
    while (seen.has(name)) name = `${name.slice(0, 30)}-x`
    seen.add(name)
    return { name, value }
  })
}

/** Global application commands: `/relay` with one subcommand per typed command. */
export function commandsBody(): unknown[] {
  const sub = (name: string, description: string, options?: unknown[]) => ({
    type: 1,
    name,
    description,
    ...(options === undefined ? {} : { options }),
  })
  const option = (name: string, description: string, required = false, values?: readonly string[]) => ({
    type: 3,
    name,
    description,
    required,
    ...(values === undefined ? {} : { choices: choiceSet(values) }),
  })
  const provider = (description: string) => option("provider", description, false, ["whatsapp", "discord"])
  return [
    {
      type: 1,
      name: "relay",
      description: "Relay status, sessions and notification settings",
      options: [
        sub("status", "Provider, preset, mode, enabled categories, pending batches"),
        sub("sessions", "Recent sessions as a numbered list"),
        sub("select", "Session that prompts and answers go to", [
          option("session", "Number from /relay sessions, or a session id", true),
        ]),
        sub("inspect", "Recent turns of a session, including a silent subagent's", [
          option("session", "Number from /relay sessions, or a session id", true),
        ]),
        sub("notifications", "Notification categories and delivery", [
          option("mode", "Delivery mode", false, ["immediate", "batch", "final_only"]),
          option("preset", "Which categories notify", false, ["all", "important", "completion"]),
          option("change", "Turn one category on or off", false, CATEGORIES.flatMap((name) => [`${name} on`, `${name} off`])),
        ]),
        sub("model", "Model that summarises notifications", [
          option("provider_id", "Provider of the model (e.g. opencode)"),
          option("model_id", "Model id (e.g. muse-spark-1.3)"),
        ]),
        sub("pair", "Link a transport through a form", [provider("whatsapp or discord")]),
        sub("unpair", "Log out and remove a transport's target", [provider("whatsapp or discord")]),
        sub("invite", "Bot install URL, so it can join a server and DM you", [
          option("provider", "Transport (discord only)", false, ["discord"]),
        ]),
        sub("group", "Create or reuse the WhatsApp group notifications go to"),
        sub("send", "Send an image file from the host", [
          option("path", "Absolute file path (png, jpg, jpeg, gif or webp)", true),
          option("caption", "Caption under the image"),
        ]),
        sub("missed", "Recent notifications held while you were at the desk", [
          option("count", "How many to list (default 5)"),
        ]),
        sub("help", "Every subcommand with its purpose"),
      ],
    },
  ]
}

/**
 * Register `/relay` without burning Discord's command buckets on every boot:
 * identical set -> nothing; missing command -> POST (5/4s bucket, not the PUT's 2/33s);
 * changed command -> PUT. The application id comes from READY, else REST. Returns the id used.
 */
export async function registerCommands(
  token: string,
  fetchImpl: typeof fetch = fetch,
  appID?: string,
): Promise<string> {
  const id = appID ?? (await applicationID(token, fetchImpl))
  const headers = { authorization: `Bot ${token}`, "content-type": "application/json" }
  const url = `${API}/applications/${encodeURIComponent(id)}/commands`
  const wanted = commandsBody() as { name: string; description: string }[]

  const listed = await send(fetchImpl, "GET", url, headers)
  if (listed.ok) {
    const existing = (await listed.json().catch(() => [])) as { name: string; description: string; options?: unknown }[]
    const have = existing.find((entry) => entry.name === "relay")
    const want = wanted.find((entry) => entry.name === "relay")
    if (have !== undefined && want !== undefined && stable(have) === stable(want)) return id // already current
    if (have === undefined && want !== undefined) {
      // the create bucket is far kinder than the replace bucket
      const created = await send(fetchImpl, "POST", url, headers, want)
      if (created.ok) return id
      if (created.status !== 429) {
        // a failed create (400 body, 403) falls through to the full replace below
        const text = await created.text().catch(() => "")
        if (created.status !== 400 && created.status !== 403) {
          throw new Error(`discord command creation failed: ${created.status} ${text}`)
        }
      } else {
        const text = await created.text().catch(() => "")
        throw new RateLimitedError(retryWindow(text))
      }
    }
  }

  const response = await send(fetchImpl, "PUT", url, headers, wanted)
  if (!response.ok) {
    const text = await response.text().catch(() => "")
    if (response.status === 429) {
      // Discord's own window: honor it instead of hammering a PUT that can never land
      throw new RateLimitedError(retryWindow(await text))
    }
    // response body only: the Authorization header never reaches a log or an error message
    throw new Error(`discord command registration failed: ${response.status} ${text}`)
  }
  return id
}

const send = (fetchImpl: typeof fetch, method: string, url: string, headers: Record<string, string>, body?: unknown): Promise<Response> =>
  fetchImpl(url, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

/** Field order must not matter: Discord reshapes an accepted command before echoing it. */
const stable = (value: unknown): string => JSON.stringify(sortKeys(value))

const sortKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, sortKeys(entry)]),
    )
  }
  return value
}

/** Discord answered 429: the retry must wait `delayMs`, not the default interval. */
export class RateLimitedError extends Error {
  readonly delayMs: number
  constructor(delayMs: number) {
    super(`discord rate limited, retry in ${Math.round(delayMs / 1000)}s`)
    this.name = "RateLimitedError"
    this.delayMs = delayMs
  }
}

/** `retry_after` from a 429 body, floored at 5s and capped at 2min; unparsable bodies use the floor. */
const retryWindow = (text: string): number => {
  let waitMs = 5_000
  try {
    const body = JSON.parse(text) as { retry_after?: unknown }
    if (typeof body.retry_after === "number" && body.retry_after > 0) {
      waitMs = Math.min(Math.ceil(body.retry_after * 1_000), 120_000)
    }
  } catch {
    // unparsable body: the fixed floor above still applies
  }
  return waitMs
}

/** The application the commands belong to: its own endpoint, then the bot user as a last resort. */
async function applicationID(token: string, fetchImpl: typeof fetch): Promise<string> {
  const headers = { authorization: `Bot ${token}` }
  for (const path of ["/oauth2/applications/@me", "/users/@me"]) {
    const response = await fetchImpl(`${API}${path}`, { headers })
    if (!response.ok) continue
    const body = (await response.json().catch(() => ({}))) as { id?: unknown }
    if (typeof body.id === "string" && body.id !== "") return body.id
  }
  throw new Error("discord application id unavailable (DISCORD_BOT_TOKEN not accepted)")
}

/**
 * Edit the deferred reply, then post any overflow chunks as ephemeral followups. When the deferral
 * never landed, answer through the interaction callback instead: an edit of `@original` that does
 * not exist leaves Discord's client spinning until the command times out.
 */
async function answerInteraction(
  interaction: DiscordInteraction,
  appID: string | undefined,
  chunks: readonly string[],
  fetchImpl: typeof fetch,
  deferred: boolean,
  log: Logger,
): Promise<void> {
  const base = `${API}/webhooks/${appID ?? "@me"}/${interaction.token}`
  const headers = { "content-type": "application/json" }
  const [first, ...rest] = chunks
  // A failed delivery used to disappear (and left the client spinning): name it, minus the token.
  const deliver = async (stage: string, request: () => Promise<Response>): Promise<boolean> => {
    try {
      const response = await request()
      if (response.ok) return true
      log.warn({ status: response.status, interactionID: interaction.id, stage }, "discord interaction answer rejected")
    } catch (error) {
      log.warn({ err: errText(error), interactionID: interaction.id, stage }, "discord interaction answer failed")
    }
    return false
  }
  if (!deferred) {
    await deliver("callback", () =>
      fetchImpl(`${API}/interactions/${interaction.id}/${interaction.token}/callback`, {
        method: "POST",
        headers,
        body: JSON.stringify({ type: 4, data: { content: first ?? "", flags: EPHEMERAL } }),
      }),
    )
  } else if (first !== undefined) {
    const edited = await deliver("@original", () =>
      fetchImpl(`${base}/messages/@original`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ content: first, flags: EPHEMERAL }),
      }),
    )
    // one followup fallback: a PATCH can fail on a deferral that landed late, and a POST still answers
    if (!edited) {
      await deliver("followup", () =>
        fetchImpl(base, { method: "POST", headers, body: JSON.stringify({ content: first, flags: EPHEMERAL }) }),
      )
    }
  }
  for (const chunk of rest) {
    await deliver("followup", () =>
      fetchImpl(base, { method: "POST", headers, body: JSON.stringify({ content: chunk, flags: EPHEMERAL }) }),
    )
  }
}

export interface GatewayOptions {
  /** Bot token; sent in IDENTIFY and never logged. */
  token: string
  log: Logger
  fetchImpl?: typeof fetch
  /** Socket factory; defaults to `ws`. Tests stub it. */
  socket?: (url: string) => GatewaySocket
  /** Reconnect delay for a failed attempt; defaults to the shared retry backoff. */
  backoff?: (attempt: number) => number
  onMessage: (message: DiscordMessage) => void | Promise<void>
  onInteraction: (interaction: DiscordInteraction) => void | Promise<void>
  /** READY or RESUMED: the gateway is the inbound path again. */
  onReady?: (appID: string | undefined) => void
  /** Socket gone: REST polling carries inbound until the next READY. The close names the reason. */
  onDown?: (close?: GatewayClose) => void
}

export interface DiscordGateway {
  start(): void
  stop(): void
  live(): boolean
  /** Registers the slash commands if that has not succeeded yet. */
  register(): Promise<void>
  applicationID(): string | undefined
  /** Answer one interaction: edit the deferred reply, or answer it directly when the defer failed. */
  answer(interaction: DiscordInteraction, chunks: readonly string[], deferred?: boolean): Promise<void>
}

/**
 * Discord gateway v10: IDENTIFY, heartbeat, RESUME on a dropped socket with the shared backoff.
 * Dispatch is handed straight to the transport's inbound pipeline, so the gateway and the poll
 * share one handler and the dedupe store keeps a double delivery from being answered twice.
 */
export function createDiscordGateway({
  token,
  log,
  fetchImpl = fetch,
  socket: socketOf = (url) => new WebSocket(url) as unknown as GatewaySocket,
  backoff = retryDelayMs,
  onMessage,
  onInteraction,
  onReady,
  onDown,
}: GatewayOptions): DiscordGateway {
  let socket: GatewaySocket | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let reconnect: ReturnType<typeof setTimeout> | undefined
  let registerTimer: ReturnType<typeof setTimeout> | undefined
  let seq: number | null = null
  let sessionID: string | undefined
  let resumeURL: string | undefined
  let appID: string | undefined
  let acknowledged = true
  let attempt = 0
  let ready = false
  let stopped = false
  let registered = false
  let registering: Promise<void> | undefined

  const send = (payload: unknown): void => {
    try {
      socket?.send(JSON.stringify(payload))
    } catch (error) {
      log.warn({ err: errText(error) }, "discord gateway send failed")
    }
  }

  const stopHeartbeat = (): void => {
    if (heartbeat !== undefined) clearInterval(heartbeat)
    heartbeat = undefined
  }

  const schedule = (close?: GatewayClose): void => {
    if (stopped) return
    attempt += 1
    const ms = backoff(attempt)
    // closeHint names the fix in one line: 4014 is a portal intent, 4004 is a bad token
    log.warn(
      { ms, attempt, ...(close === undefined ? {} : { close, hint: closeHint(close) }) },
      "discord gateway down, polling until reconnect",
    )
    onDown?.(close)
    reconnect = setTimeout(connect, ms)
    reconnect.unref?.()
  }

  const register = (): Promise<void> => {
    if (registered) return Promise.resolve()
    if (registering !== undefined) {
      // the start-up attempt is in flight: retry after it if it failed, so READY's app id is used
      return registering.then(() => register())
    }
    registering = (async () => {
      try {
        // READY may have named the application meanwhile: never replace it with the REST lookup
        const id = await registerCommands(token, fetchImpl, appID)
        appID ??= id
        registered = true
        // global scope: no guild id is configured, so no per-guild PUT; Discord still propagates it
        log.info({ applicationID: appID, scope: "global" }, "discord slash commands registered")
      } catch (error) {
        // a failed PUT only costs the slash surface: typed commands keep working. The gateway may be
        // down (4014), so retry on a timer too: the portal fix must register without a host restart.
        // `{ error }` renders `{}` under pino: the message carries the status and the fix
        log.warn({ err: errText(error), delayMs: registerDelayMs(error) }, "discord command registration failed, retrying")
        if (stopped) return
        if (registerTimer !== undefined) clearTimeout(registerTimer)
        registerTimer = setTimeout(() => {
          registerTimer = undefined
          void register()
        }, registerDelayMs(error))
        registerTimer.unref?.()
      } finally {
        registering = undefined
      }
    })()
    return registering
  }

  const dispatch = (type: string | null | undefined, data: unknown): void => {
    if (type === "READY") {
      sessionID = textOf(data, "session_id")
      resumeURL = textOf(data, "resume_gateway_url")
      appID = textOf(record(data)?.["application"], "id") ?? appID
      attempt = 0
      ready = true
      log.info({ user: textOf(record(data)?.["user"], "username") }, "discord gateway ready")
      onReady?.(appID)
      void register()
      return
    }
    if (type === "RESUMED") {
      attempt = 0
      ready = true
      onReady?.(appID)
      return
    }
    if (type === "MESSAGE_CREATE") {
      void Promise.resolve(onMessage(data as DiscordMessage)).catch((error: unknown) =>
        log.error({ err: errText(error) }, "discord gateway inbound handling failed"),
      )
      return
    }
    if (type === "INTERACTION_CREATE") {
      void Promise.resolve(onInteraction(data as DiscordInteraction)).catch((error: unknown) =>
        log.error({ err: errText(error) }, "discord interaction handling failed"),
      )
    }
  }

  const identify = (): void => {
    send({
      op: 2,
      d: {
        token,
        intents: GATEWAY_INTENTS,
        properties: { os: process.platform, browser: "opencode-relay", device: "opencode-relay" },
      },
    })
  }

  const handle = (payload: Payload): void => {
    switch (payload.op) {
      case 10: {
        const interval = numberOf(payload.d, "heartbeat_interval") ?? DEFAULT_HEARTBEAT_MS
        stopHeartbeat()
        heartbeat = setInterval(() => {
          if (!acknowledged) {
            log.warn("discord gateway heartbeat not acked, reconnecting")
            // fail over now, not when the close handshake finishes: a half-open socket can take
            // closeTimeout to report, and readiness is what keeps polling switched off
            ready = false
            onDown?.()
            socket?.close(ZOMBIE)
            return
          }
          acknowledged = false
          send({ op: 1, d: seq })
        }, interval)
        heartbeat.unref?.()
        // a live session resumes; a fresh one identifies
        if (sessionID !== undefined) send({ op: 6, d: { token, session_id: sessionID, seq } })
        else identify()
        return
      }
      case 11:
        acknowledged = true
        return
      case 1:
        send({ op: 1, d: seq })
        return
      case 7:
        log.warn("discord gateway asked for a reconnect")
        socket?.close()
        return
      case 9: {
        // resumable=false means the session is gone: the next HELLO must identify again
        if (payload.d !== true) {
          sessionID = undefined
          resumeURL = undefined
          seq = null
        }
        socket?.close()
        return
      }
      case 0: {
        if (typeof payload.s === "number") seq = payload.s
        dispatch(payload.t, payload.d)
      }
    }
  }

  function connect(): void {
    if (stopped) return
    const url = resumeURL === undefined ? GATEWAY_URL : `${resumeURL}/?v=10&encoding=json`
    let opened: GatewaySocket
    try {
      opened = socketOf(url)
    } catch (error) {
      log.error({ err: errText(error) }, "discord gateway socket could not open")
      schedule()
      return
    }
    socket = opened
    opened.onmessage = (event) => {
      try {
        handle(JSON.parse(String(event.data)) as Payload)
      } catch (error) {
        log.warn({ err: errText(error) }, "discord gateway payload unreadable")
      }
    }
    opened.onerror = (event) => log.warn({ error: String(event) }, "discord gateway socket error")
    opened.onclose = (event) => {
      if (socket !== opened) return
      socket = undefined
      stopHeartbeat()
      ready = false
      acknowledged = true
      if (stopped) return
      const close: GatewayClose = {
        code: event.code,
        ...(event.reason === undefined || event.reason === "" ? {} : { reason: event.reason }),
      }
      if (FATAL.has(close.code)) {
        log.error({ code: close.code, hint: closeHint(close) }, "discord gateway refused the connection, polling only")
        onDown?.(close)
        return
      }
      schedule(close)
    }
  }

  return {
    start() {
      stopped = false
      if (reconnect !== undefined) clearTimeout(reconnect)
      reconnect = undefined
      // register before the socket: the REST PUT works while the gateway is down (4014), and a
      // Discord user must find /relay listed even then
      void register()
      connect()
    },
    stop() {
      stopped = true
      if (reconnect !== undefined) clearTimeout(reconnect)
      reconnect = undefined
      if (registerTimer !== undefined) clearTimeout(registerTimer)
      registerTimer = undefined
      stopHeartbeat()
      const closing = socket
      socket = undefined
      ready = false
      closing?.close(1000)
    },
    live() {
      return ready
    },
    register,
    applicationID() {
      return appID
    },
    async answer(interaction, chunks, deferred = true) {
      await answerInteraction(interaction, appID, chunks, fetchImpl, deferred, log)
    },
  }
}
