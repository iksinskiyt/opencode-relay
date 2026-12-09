import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import pino from "pino"
import qrcode from "qrcode-terminal"
import { addToAllowlist, type Config, loadConfig, setDiscordTarget, updateConfig } from "./config.js"
import { discordToken } from "./env.js"
import type { CorrelationStore } from "./interactions/correlation.js"
import { LINKED_TEXT, linkDiscord, gatewayState } from "./providers/discord.js"
import { closeHint } from "./providers/discord-gateway.js"
import { boundedFetch } from "./timeout.js"
import type { PairingSocket } from "./providers/whatsapp.js"

const PROVIDER_KEY = "provider"
const NUMBER_KEY = "number"
const TARGET_KEY = "target"
const DISCORD_ID_KEY = "id"
const MANUAL_NEXT =
  'whatsapp: linked, but config.json could not be updated\nset provider to "whatsapp" in config.json by hand, then restart OpenCode'
const MANUAL_DISCORD =
  'set discord.enabled true, discord.target ("channel" or "dm"), then discord.channelID or discord.dmUserID'
const LINKED_NEXT = "whatsapp: linked - provider flipped to whatsapp automatically, restart OpenCode to go live"
const RESTART_NEXT = "whatsapp: linked - restart OpenCode so the relay connects with the new credentials"
/** Appended to a link notice: the number the link proved is what a fail-closed allowlist needs. */
const allowlisted = (number: string | undefined): string =>
  number === undefined ? "" : `\nallowlisted ${number} in security.allowlist, so this chat can command the relay`
const STARTED_NEXT =
  "whatsapp: pairing started but not completed - the phone never finished the link; enter the fresh code fast"
const NOT_COMPLETED_NEXT =
  "whatsapp: phone has not completed the link yet - enter the code on the phone, then re-run /relay pair whatsapp"

export const PAIR_USAGE = "usage: /relay pair [whatsapp|discord]"
const DISCORD_API = "https://discord.com/api/v10"
/** View Channels (1024) + Send Messages (2048) + Attach Files (32768) + Read Message History (65536). */
const MINIMAL_PERMISSIONS = "101376"
const PAIR_STEPS = [
  "1. On your phone: WhatsApp > Linked devices > Link with code",
  "2. Type the code shown above",
  "the code expires within minutes; run /relay pair whatsapp again for a new one",
]
const log = pino({ name: "opencode-relay" })

/** `/relay pair` reads: where creds live, the Discord token, and the live WhatsApp socket. */
export interface PairingDeps {
  /** Auth-state root, as the provider sees it; defaults to `auth-state` next to config.json. */
  dataDir?: string
  /** Environment for the Discord token check; defaults to process.env, then HKCU\Environment. */
  env?: Record<string, string | undefined>
  /** Asks the running WhatsApp socket for a code; absent when no socket is up. */
  whatsappCode?: (phoneNumber: string) => Promise<string>
  /** Logs the WhatsApp device out server-side for `/relay unpair`; absent without a live socket. */
  whatsappLogout?: () => Promise<void>
  /** Registers the Discord slash commands after a target is linked; absent without a relay running. */
  onDiscordLinked?: () => Promise<void>
  /** Opens a socket just for pairing when the provider has none; defaults to Baileys. */
  openPairingSocket?: (authDir: string) => Promise<PairingSocket>
  /** The after-link config flip; tests swap it for one that fails. */
  flipProvider?: (configPath: string) => Promise<boolean>
  /** Where a failed flip reports the manual fallback; absent when only returned text is available. */
  notify?: (text: string) => void | Promise<void>
}

/** The token both pair paths read: injected env in tests, process env then the registry in the host. */
function pairingToken(deps: { pairing?: PairingDeps }): string | undefined {
  const env = deps.pairing?.env
  return discordToken(env === undefined ? {} : { env }).value
}

/** What the text path of `/relay pair` reads. */
export interface PairTextDeps {
  configPath: string
  pairing?: PairingDeps
}

/** Where the interactive pair form goes. */
export interface PairFormDeps {
  store: CorrelationStore
  /** Session whose TUI shows the popup. */
  sessionID: string
  /** The plugin host's form API (`ctx.session.form`). */
  forms: FormApi
}

export type FormValue = string | number | boolean | readonly string[]

/** One field of a form we create; the TUI renders `options` as a picker. */
interface FormField {
  key: string
  title: string
  type: "string"
  required?: boolean
  placeholder?: string
  options?: ReadonlyArray<{ value: string; label: string }>
}

/** A field as the host reports it (`ctx.session.form.get`): only what a chat answer needs. */
export interface FormFieldView {
  readonly key?: string
  readonly title?: string
  readonly type?: string
  readonly hidden?: boolean
  readonly required?: boolean
  readonly options?: ReadonlyArray<{ readonly value?: string; readonly label?: string }>
}

/**
 * The plugin host's form API (`ctx.session.form`), the only path to a session form: `create` opens
 * one in the TUI, `get` reads its fields, `reply` answers it, `cancel` kills it. The plugin host
 * owns the server connection, so the relay never speaks HTTP to it.
 */
export interface FormApi {
  create: (input: {
    readonly sessionID: string
    readonly title: string
    readonly fields: readonly FormField[]
  }) => Promise<{ readonly id: string }>
  get: (input: { readonly sessionID: string; readonly formID: string }) => Promise<{
    readonly fields?: readonly FormFieldView[]
  }>
  reply: (input: {
    readonly sessionID: string
    readonly formID: string
    readonly answer: Readonly<Record<string, FormValue>>
  }) => Promise<void>
  cancel: (input: { readonly sessionID: string; readonly formID: string }) => Promise<void>
}

/** The notice a form answer produces; same shape as a command reply. */
export interface PairNotice {
  sessionID: string
  text: string
  description: string
}

export interface PairReplyDeps extends PairTextDeps {
  store: CorrelationStore
  /** The plugin host's form API (`ctx.session.form`). */
  forms: FormApi
  /** Discord HTTP client; defaults to the global fetch. */
  fetchImpl?: typeof fetch
  notice: (message: PairNotice) => Promise<void>
}

/** The text `/relay pair` answers with, shared by the chat command and transport inbound. */
export async function pairText(args: readonly string[], deps: PairTextDeps): Promise<string> {
  const state = await whatsappState(deps)
  const { config, dir: whatsappDir, link } = state
  const token = pairingToken(deps)
  const dm = config.discord.target === "dm"
  const id = dm ? config.discord.dmUserID : config.discord.channelID
  const discord = `discord: token ${token ? "set" : "missing"}, ${dm ? "dm user" : "channel"} ${id ? "set" : "missing"}`
  const status =
    link === "linked" ? `paired (${whatsappDir})` : link === "started" ? "pairing started but not completed" : "not paired"
  const whatsapp = `whatsapp: ${status}`

  const name = args[0]?.toLowerCase()
  if (name === undefined) return [whatsapp, discord, PAIR_USAGE].join("\n")
  if (name === "discord") {
    if (token !== undefined && id !== undefined && id !== "") {
      // an existing DM target is a user ID: heal an empty allowlist on the spot, not only on a new pair
      const allowlist = dm ? await allowDiscordUser(deps.configPath, id) : ""
      return `${discord} - nothing to do, the bot is connected to that ${dm ? "DM" : "channel"}${allowlist}`
    }
    return [
      discord,
      "1. Put the bot token in the environment as DISCORD_BOT_TOKEN (never in config.json)",
      "2. Run /relay pair and pick Discord: the form asks channel vs DM, then the ID, and checks it live",
      `   by hand: ${MANUAL_DISCORD}`,
      "3. Restart OpenCode; the token itself is never echoed here",
    ].join("\n")
  }
  if (name !== "whatsapp") return PAIR_USAGE
  if (link === "linked") {
    // creds from an earlier link can exist without the flip (the pairing socket closed on 515):
    // the missing provider switch is the only thing left to finish
    if (config.provider === "whatsapp") {
      // a link that never wrote its own allowlist entry heals here instead of locking the chat out
      const number = await allowWhatsAppNumber(deps.configPath, whatsappDir)
      return `whatsapp: already paired (${whatsappDir})\nto re-pair: stop OpenCode, delete that folder, then run /relay pair whatsapp again${allowlisted(number)}`
    }
    const flipped = await (deps.pairing?.flipProvider ?? flipProvider)(deps.configPath)
    return flipped ? `${LINKED_NEXT}${allowlisted(await allowWhatsAppNumber(deps.configPath, whatsappDir))}` : MANUAL_NEXT
  }
  const phone = (config.whatsapp.target ?? "").replace(/\D/g, "")
  if (phone === "") {
    return [
      whatsapp,
      'set whatsapp.target in config.json to your international number, digits only (e.g. "491234567890"), then run /relay pair whatsapp again',
    ].join("\n")
  }
  const code = await numberCode(phone, deps, state)
  return link === "started" ? `${STARTED_NEXT}\n${code}` : code
}

/**
 * `/relay invite`: the bot's install URL. The token authenticates the app-id lookup and never reaches
 * the URL or the text; a DM Discord refuses for lack of a shared guild (50278) is what it fixes.
 */
export async function discordInvite(deps: PairTextDeps & { fetchImpl?: typeof fetch }): Promise<string> {
  const token = pairingToken(deps)
  if (token === undefined) return "discord: no bot token - set DISCORD_BOT_TOKEN, then run /relay invite again"
  const config = await loadConfig(deps.configPath)
  const permissions = config.discord.permissions || MINIMAL_PERMISSIONS
  if (!/^\d+$/.test(permissions)) {
    return `discord: discord.permissions in config.json must be the digits of the permission integer, got "${permissions}"`
  }
  try {
    // the bot user's own id is the client_id the install URL takes; the token authenticates only
    // bounded: a Discord call that hangs must fail the invite, not freeze the command
    const response = await boundedFetch(deps.fetchImpl ?? fetch)(`${DISCORD_API}/users/@me`, {
      headers: { authorization: `Bot ${token}` },
    })
    if (!response.ok) return `discord: invite unavailable - the bot token was rejected (${response.status})`
    const body = (await response.json().catch(() => ({}))) as { id?: unknown }
    if (typeof body.id !== "string" || body.id === "") {
      return "discord: invite unavailable - Discord's /users/@me answer carries no id"
    }
    const scope = "bot+applications.commands"
    return [
      `invite the bot: https://discord.com/oauth2/authorize?client_id=${body.id}&permissions=${permissions}&scope=${scope}`,
      "open the link, pick the server, authorize - the bot then shares a guild with you, so its DMs land",
      `portal instead: OAuth2 > URL Generator, tick bot + applications.commands and the same permission boxes (${permissions})`,
    ].join("\n")
  } catch (error) {
    return `discord: invite unavailable - ${(error as Error).message}`
  }
}

/**
 * The next step for a provider the user picked. A present token with no target is the normal first
 * pair, so it opens the channel-vs-DM form; the plain steps stay for callers that cannot show one.
 * Returns the text to show, or undefined when a form is now the step the user answers.
 */
export async function pairChoice(
  choice: "whatsapp" | "discord",
  sessionID: string,
  deps: PairReplyDeps,
): Promise<string | undefined> {
  const state = await whatsappState(deps)
  if (choice === "discord") {
    // no token means no live check, and a linked target has nothing left to do: text either way
    if (pairingToken(deps) === undefined || discordReady(state.config)) return pairText([choice], deps)
    await createForm(
      { store: deps.store, sessionID, forms: deps.forms },
      "Discord target",
      [
        {
          key: TARGET_KEY,
          title: "Where should the relay talk?",
          type: "string",
          required: true,
          options: [
            { value: "channel", label: "A server channel" },
            { value: "dm", label: "A DM with me" },
          ],
        },
      ],
      "discord-target",
    )
    return undefined
  }
  if (state.link !== "linked" && (state.config.whatsapp.target ?? "").replace(/\D/g, "") === "") {
    await createForm(
      { store: deps.store, sessionID, forms: deps.forms },
      "WhatsApp number",
      [
        {
          key: NUMBER_KEY,
          title: "International number, digits only",
          type: "string",
          required: true,
          placeholder: "491234567890",
        },
      ],
      "number",
    )
    return undefined
  }
  return pairText([choice], deps)
}

/** Opens the provider picker in the TUI and records the form so its reply resolves. */
export async function createPairForm(deps: PairFormDeps): Promise<string> {
  await createForm(
    deps,
    "Pair a provider",
    [
      {
        key: PROVIDER_KEY,
        title: "Provider",
        type: "string",
        required: true,
        options: [
          { value: "whatsapp", label: "WhatsApp" },
          { value: "discord", label: "Discord" },
        ],
      },
    ],
    "provider",
  )
  return "pair: choose a provider in the form"
}

/**
 * A `form.replied` event for one of our pair forms: asks for the number, or posts the code/steps
 * into the session. Returns false when the form is not a live pair form.
 */
export async function handlePairReply(
  reply: { id: string; sessionID: string; answer: Readonly<Record<string, FormValue>> },
  deps: PairReplyDeps,
): Promise<boolean> {
  const record = deps.store.get(reply.id)
  if (record === undefined || record.type !== "pairing" || record.status !== "pending") return false
  const say = async (text: string): Promise<void> => {
    await deps.notice({ sessionID: reply.sessionID, text, description: text })
  }

  if (record.pair === "number") {
    const phone = String(reply.answer[NUMBER_KEY] ?? "").replace(/\D/g, "")
    const text =
      phone === "" ? PAIR_USAGE : await numberCode(phone, withNotify(deps, reply.sessionID), await whatsappState(deps))
    await say(text)
  } else if (record.pair === "discord-target") {
    const choice = reply.answer[TARGET_KEY]
    if (choice === "channel" || choice === "dm") {
      await createForm(
        { store: deps.store, sessionID: reply.sessionID, forms: deps.forms },
        choice === "dm" ? "Discord user ID" : "Discord channel ID",
        [
          {
            key: DISCORD_ID_KEY,
            title: choice === "dm" ? "Your Discord user ID" : "Channel ID",
            type: "string",
            required: true,
            placeholder: "123456789012345678",
          },
        ],
        choice === "dm" ? "discord-dm" : "discord-channel",
      )
    } else {
      await say(`discord: no target picked - run /relay pair again`)
    }
  } else if (record.pair === "discord-channel" || record.pair === "discord-dm") {
    await linkDiscordReply(record.pair === "discord-dm" ? "dm" : "channel", reply.answer, deps, say)
  } else {
    const choice = reply.answer[PROVIDER_KEY]
    if (choice !== "whatsapp" && choice !== "discord") {
      await say(PAIR_USAGE)
    } else {
      const text = await pairChoice(choice, reply.sessionID, withNotify(deps, reply.sessionID))
      if (text !== undefined) await say(text)
    }
  }
  await deps.store.complete(record.messageID)
  return true
}

/** A configured discord needs the id its target mode uses; the token is checked separately. */
function discordReady(config: Config): boolean {
  const id = config.discord.target === "dm" ? config.discord.dmUserID : config.discord.channelID
  return id !== undefined && id !== ""
}

/**
 * Last gateway close as one notice line: 4014 means the portal's MESSAGE_CONTENT toggle is off.
 * Empty when no gateway has failed against this state root.
 */
async function gatewayHint(deps: PairTextDeps): Promise<string> {
  const state = await gatewayState(deps.pairing?.dataDir ?? join(dirname(deps.configPath), "auth-state"))
  return state?.close === undefined ? "" : `\ngateway: last close ${closeHint(state.close)}`
}

/**
 * The id the user typed: check it against Discord, post the proof notice, then persist the pick.
 * A failure shows Discord's own error text; the token is never in a response body.
 */async function linkDiscordReply(
  target: "channel" | "dm",
  answer: Readonly<Record<string, FormValue>>,
  deps: PairReplyDeps,
  say: (text: string) => Promise<void>,
): Promise<void> {
  const id = String(answer[DISCORD_ID_KEY] ?? "").trim()
  const kind = target === "dm" ? "user" : "channel"
  if (id === "") {
    await say(`discord: no ${kind} ID given - run /relay pair again`)
    return
  }
  const token = pairingToken(deps) ?? ""
  try {
    await linkDiscord(target === "dm" ? { dmUserID: id } : { channelID: id }, token, deps.fetchImpl ?? fetch)
  } catch (error) {
    // validation failed, so the by-hand config is the fallback, not the first answer
    const message = (error as Error).message
    // 50278: no shared guild, so Discord refuses the DM - the install URL is the way out
    const hint = message.includes("50278")
      ? `\n${await discordInvite(deps)}`
      : `\nby hand: ${MANUAL_DISCORD}`
    await say(`discord: not linked - ${message}${hint}`)
    return
  }
  try {
    await setDiscordTarget(deps.configPath, target, id)
  } catch (error) {
    await say(
      `discord: linked, but config.json could not be updated (${(error as Error).message}); set discord.target "${target}" and the ${kind} ID by hand`,
    )
    return
  }
  // a DM target is a user ID: the one Discord identity that can be allowlisted from a pair
  const allowlist =
    target === "dm"
      ? await allowDiscordUser(deps.configPath, id)
      : "\nallowlist: a channel pair proves no user ID - add your Discord user ID to security.allowlist by hand"
  // the last gateway close is why the link may not go live: 4014 names the portal toggle to flip
  const gateway = await gatewayHint(deps)
  await say(`discord: linked - posted "${LINKED_TEXT}"; restart OpenCode to go live${allowlist}${gateway}`)
  // the gateway registers on connect; a pair done while polling needs the commands now
  try {
    await deps.pairing?.onDiscordLinked?.()
  } catch (error) {
    log.warn({ error }, "discord command registration after pairing failed")
  }
}

interface WhatsAppState {
  config: Config
  dir: string
  link: LinkState
}

/** What creds.json proves: nothing, a started pairing, or a device WhatsApp registered. */
export type LinkState = "none" | "started" | "linked"

async function whatsappState(deps: PairTextDeps): Promise<WhatsAppState> {
  const config = await loadConfig(deps.configPath)
  const root = deps.pairing?.dataDir ?? join(dirname(deps.configPath), "auth-state")
  const dir = join(root, "whatsapp")
  return { config, dir, link: linkState(dir) }
}

/**
 * What creds.json proves: nothing, a started pairing, or a device WhatsApp registered. `me.id` alone
 * is not proof (a pairing code writes it before the phone confirms) and `registered` is only flipped
 * by the phone-number flow, so a QR link is proven by `account`, which the handshake itself writes.
 */
export function linkState(dir: string): LinkState {
  const { id, registered, account } = credentials(dir)
  if (id === undefined) return "none"
  return registered || account ? "linked" : "started"
}

/** `me.id`, `registered` and a paired device `account` from creds.json; a missing file proves nothing. */
function credentials(dir: string): { id?: string; registered: boolean; account: boolean } {
  try {
    // the file is the creds object itself: useMultiFileAuthState writes JSON.stringify(creds)
    const creds = JSON.parse(readFileSync(join(dir, "creds.json"), "utf8")) as {
      me?: { id?: unknown }
      registered?: unknown
      account?: unknown
    }
    const id = typeof creds.me?.id === "string" && creds.me.id !== "" ? creds.me.id : undefined
    return {
      ...(id === undefined ? {} : { id }),
      registered: creds.registered === true,
      account: typeof creds.account === "object" && creds.account !== null,
    }
  } catch {
    return { registered: false, account: false }
  }
}

/** Our own bare number from creds.json: the identity a completed link proved. */
export function ownNumber(dir: string): string | undefined {
  const { id } = credentials(dir)
  return id === undefined ? undefined : (id.split("@")[0]?.split(":")[0] ?? id)
}

/**
 * Adds the number a link proved to the allowlist and returns it for the notice. A write failure is
 * reported, never thrown: the link itself is done, and the allowlist stays editable by hand.
 */
async function allowWhatsAppNumber(configPath: string, dir: string): Promise<string | undefined> {
  const number = ownNumber(dir)
  if (number === undefined) return undefined
  try {
    await addToAllowlist(configPath, number)
  } catch (error) {
    log.warn({ error }, "whatsapp linked but the allowlist could not be updated")
  }
  return number
}

/** The notice line for a Discord allowlist entry; a failed write says the manual step instead. */
async function allowDiscordUser(configPath: string, userID: string): Promise<string> {
  try {
    await addToAllowlist(configPath, userID)
    return `\nallowlisted ${userID} in security.allowlist, so you can command the relay`
  } catch (error) {
    log.warn({ error }, "discord linked but the allowlist could not be updated")
    return "\nallowlist not updated: add your Discord user ID to security.allowlist by hand"
  }
}

/**
 * Asks for a pairing code. A live provider socket is preferred; when there is none (the transport is
 * disabled or its socket is down) a transient socket pairs and keeps the creds it saves.
 */
async function numberCode(phone: string, deps: PairTextDeps, state: WhatsAppState): Promise<string> {
  const live = deps.pairing?.whatsappCode
  if (live !== undefined) {
    try {
      return codeNotice(await live(phone), false)
    } catch {
      // no provider socket after all: the transient one below is the only path left
    }
  }
  let reason = "unknown"
  // two attempts: a socket that closed before the code was asked for (e.g. 428) deserves one retry
  for (let attempt = 0; attempt < 2; attempt++) {
    let sock: PairingSocket | undefined
    try {
      sock = await open(deps)(state.dir)
      const socket = sock
      const code = await socket.requestPairingCode(phone)
      // the phone finishes the link on this socket, so it must outlive the notice
      void socket
        .waitForLink()
        .then(async (linked) => {
          // a real link usually arrives as a 515 close (restart required), not an open event, so
          // the creds on disk decide; close() first so their write has landed
          await socket.close()
          // an open/wait flag alone is not a link: re-read, because unregistered creds mean the
          // phone started pairing and never finished, and a flip there would strand the config
          if (linkState(state.dir) !== "linked") {
            if (linked) await deps.pairing?.notify?.(NOT_COMPLETED_NEXT)
            return
          }
          // always rewrite: an earlier `/relay unpair` leaves whatsapp.enabled false, and the
          // provider flag alone would not turn the transport back on
          const already = state.config.provider === "whatsapp"
          if (!(await (deps.pairing?.flipProvider ?? flipProvider)(deps.configPath))) {
            await deps.pairing?.notify?.(MANUAL_NEXT)
            return
          }
          const number = await allowWhatsAppNumber(deps.configPath, state.dir)
          await deps.pairing?.notify?.(`${already ? RESTART_NEXT : LINKED_NEXT}${allowlisted(number)}`)
        })
        .catch(() => void socket.close())
      return codeNotice(code, true, socket.qr())
    } catch (error) {
      await sock?.close()
      reason = error instanceof Error ? error.message : String(error)
      // paired by name: importing the error class would pull Baileys into this module's graph
      if ((error as Error | undefined)?.name !== "PairingUnavailableError") break
    }
  }
  // creds that already hold a linked device make every attempt take the login path, which
  // WhatsApp terminates: only a clean auth dir can pair again
  const next =
    state.link === "linked"
      ? "auth-state/whatsapp already holds a linked device; delete that folder, then run /relay pair whatsapp again"
      : state.link === "started"
        ? "auth-state/whatsapp holds a pairing that never completed; delete that folder, then run /relay pair whatsapp again"
        : "check the connection, then run /relay pair whatsapp again"
  const status = state.link === "started" ? "pairing started but not completed" : "not paired"
  return `whatsapp: ${status}\npairing failed: ${reason}\n${next}`
}

/** Makes whatsapp the provider after our link; false when config.json cannot be written. */
export async function flipProvider(configPath: string): Promise<boolean> {
  try {
    await updateConfig(configPath, (config) => {
      config.provider = "whatsapp"
      config.whatsapp = { ...config.whatsapp, enabled: true }
    })
    return true
  } catch (error) {
    log.error({ error }, "whatsapp linked but config.json could not be updated")
    return false
  }
}

/** The form path can post a follow-up; the plain chat path only gets the returned text. */
function withNotify(deps: PairReplyDeps, sessionID: string): PairReplyDeps {
  return {
    ...deps,
    pairing: {
      ...deps.pairing,
      notify: (text) => deps.notice({ sessionID, text, description: text }),
    },
  }
}

function codeNotice(code: string, transient: boolean, qr?: string): string {
  // link instructions only: the go-live step comes with the linked notice, after the phone links
  const next = !transient
    ? "next: enter the code on the phone; the running relay picks the link up on the same socket"
    : "next: enter the code on the phone; the relay flips the provider to whatsapp once the phone finishes linking"
  const lines = [`whatsapp pairing code: ${code}`, ...PAIR_STEPS, next]
  // best effort: only the registration handshake offers a QR, the code-entry path never does
  if (qr !== undefined) lines.push("or scan these blocks with the phone camera (best effort):", qrText(qr))
  return lines.join("\n")
}

/** The QR as block characters, so it survives a text-only notice. */
function qrText(data: string): string {
  let blocks = ""
  qrcode.generate(data, { small: true }, (text) => {
    blocks = text
  })
  return blocks
}

/** The real socket is loaded only when a transient one is actually needed. */
function open(deps: PairTextDeps): (authDir: string) => Promise<PairingSocket> {
  return (
    deps.pairing?.openPairingSocket ??
    (async (authDir) => {
      const { openPairingSocket } = await import("./providers/whatsapp.js")
      return openPairingSocket(authDir, log)
    })
  )
}

/** Opens a form in the TUI and records it as the live pair step. */
async function createForm(
  deps: PairFormDeps,
  title: string,
  fields: FormField[],
  stage: "provider" | "number" | "discord-target" | "discord-channel" | "discord-dm",
): Promise<void> {
  const created = await deps.forms.create({ sessionID: deps.sessionID, title, fields })
  await deps.store.add({
    provider: "",
    externalUserID: "",
    chatID: "",
    messageID: created.id,
    sessionID: deps.sessionID,
    type: "pairing",
    formID: created.id,
    pair: stage,
  })
}
