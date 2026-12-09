/**
 * Mock harness: no network, no host, no real auth state. Runs the same building blocks the plugin
 * uses and prints PASS/FAIL per scenario; exits 1 when any scenario fails.
 *
 *   bun scripts/mock-scenario.ts
 */
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pino from "pino"
import { configSchema } from "../src/config.js"
import { createContentGuard, createDedupeStore } from "../src/dedupe.js"
import type { Envelope, InboundMessage } from "../src/envelope.js"
import { createCorrelationStore } from "../src/interactions/correlation.js"
import { type Decision, handleInbound, relayCommand } from "../src/interactions/inbound.js"
import { dispatched, notifiable, recentActivity, reduce } from "../src/notify.js"
import { resolvePaths } from "../src/paths.js"
import { permissionButtons } from "../src/providers/discord.js"
import { componentText } from "../src/providers/discord-gateway.js"
import { createTransports } from "../src/router.js"

const example = JSON.parse(
  await readFile(new URL("../examples/config.example.json", import.meta.url), "utf8"),
) as Record<string, unknown>
const config = (patch: Record<string, unknown> = {}) => configSchema.parse({ ...example, ...patch })
const tempDir = () => mkdtemp(join(tmpdir(), "relay-mock-"))
const log = pino({ level: "silent" })

const failures: string[] = []
const check = (name: string, condition: boolean, detail = ""): void => {
  if (condition) return
  failures.push(detail === "" ? name : `${name}: ${detail}`)
}
const run = async (name: string, scenario: () => Promise<void>): Promise<void> => {
  const before = failures.length
  try {
    await scenario()
  } catch (error) {
    failures.push(`${name} threw: ${(error as Error).message}`)
  }
  console.log(`${failures.length === before ? "PASS" : "FAIL"} ${name}`)
}

const inbox = (text: string): InboundMessage => ({
  id: `in-${text}`,
  chatID: "me@s.whatsapp.net",
  senderID: "me@s.whatsapp.net",
  text,
  selfChat: true,
})

const envelope = (text: string): Envelope => ({ id: `e-${text}`, category: "passCompleted", text, createdAt: 0 })

/** A junction is the live layout; it needs no admin rights on Windows and is a plain symlink elsewhere. */
await run("setup survives an auth-state junction onto the data dir", async () => {
  const base = await tempDir()
  const home = join(base, "data", "opencode-relay")
  const install = join(base, "install")
  await mkdir(join(home, "auth-state"), { recursive: true })
  await mkdir(install, { recursive: true })
  await writeFile(join(home, "auth-state", "creds.json"), '{"me":"x"}')
  await writeFile(join(install, "config.json"), '{"enabled":false}')
  symlinkSync(join(home, "auth-state"), join(install, "auth-state"), process.platform === "win32" ? "junction" : "dir")

  const paths = resolvePaths(join(base, "session"), install, { XDG_DATA_HOME: join(base, "data") })

  check("migrated config", paths.source === "legacy")
  check(
    "state kept as is",
    (await readFile(join(home, "auth-state", "creds.json"), "utf8")) === '{"me":"x"}',
  )
})

await run("permission -> relay -> answer -> reply", async () => {
  const dir = await tempDir()
  const prompt = reduce(
    { type: "permission.asked", data: { id: "per_1", sessionID: "ses_1", action: "write", resources: ["/external/folder"] } },
    config(),
    "fixer",
  )
  check("envelope built", prompt !== null)
  check("action", prompt?.text.includes("Action: write") ?? false)
  check("resource", prompt?.text.includes("Resource: /external/folder") ?? false)
  check("choices", prompt?.text.includes('"once"') ?? false)

  const store = await createCorrelationStore(dir)
  await store.add({
    provider: "whatsapp",
    externalUserID: "me@s.whatsapp.net",
    chatID: "me@s.whatsapp.net",
    messageID: "relay-1",
    sessionID: "ses_1",
    type: "permission",
    permissionID: "per_1",
  })
  const replies: Array<{ sessionID: string; requestID: string; decision: Decision }> = []
  const prompts: Array<{ sessionID: string; text: string }> = []
  const deps = {
    store,
    provider: "whatsapp",
    configPath: join(dir, "config.json"),
    selected: {},
    sessions: async () => [{ id: "ses_1", title: "fixer" }],
    replyPermission: async (input: { sessionID: string; requestID: string; decision: Decision }) => {
      replies.push(input)
    },
    prompt: async (input: { sessionID: string; text: string }) => {
      prompts.push(input)
    },
  }

  const answer = await handleInbound(inbox("yes"), deps)
  check("ctx.permission.reply", replies[0]?.requestID === "per_1" && replies[0]?.decision === "once")
  check("confirmation notice", answer.includes("permission per_1 answered"))
  check("record settled", store.resolve("whatsapp", "me@s.whatsapp.net", "me@s.whatsapp.net") === undefined)

  await handleInbound(inbox("next task"), deps)
  check("next free text forwards", prompts[0]?.text === "next task")
})

await run("subagent dispatch notifies, child work stays silent, inspect reads it", async () => {
  const cfg = config({
    notifications: {
      ...(example["notifications"] as Record<string, unknown>),
      categories: {
        ...(example["notifications"] as { categories: Record<string, boolean> }).categories,
        sessionStarted: true,
      },
    },
  })
  const spawn = { type: "session.created", data: { sessionID: "ses_child", parentID: "ses_parent", title: "researcher" } }
  const notice = dispatched(spawn, cfg, "orchestrator")
  check("dispatched envelope", notice !== null)
  check("sent as the orchestrator", notice?.sessionID === "ses_parent")
  check("names the child", notice?.text.includes("dispatched a subagent: researcher") ?? false)
  check("child spawn dropped from the event stream", notifiable(spawn, cfg, "ses_parent") === false)

  const childWork = { type: "session.text.ended", data: { sessionID: "ses_child", text: "child conclusion" } }
  check("child pass dropped", reduce(childWork, cfg, "researcher", "ses_parent") === null)
  const finalPass = reduce({ type: "session.idle", data: { sessionID: "ses_parent" } }, cfg, "orchestrator", null)
  check("orchestrator final relayed", finalPass?.text.includes("finished its task") ?? false)

  const seen: string[] = []
  const dir = await tempDir()
  const answer = await relayCommand(
    "inspect ses_child",
    {
      store: await createCorrelationStore(dir),
      provider: "whatsapp",
      configPath: join(dir, "config.json"),
      selected: {},
      sessions: async () => [{ id: "ses_child", title: "researcher" }],
      inspect: async ({ sessionID }) => {
        seen.push(sessionID)
        return recentActivity([{ type: "assistant", content: [{ type: "text", text: "use rust" }] }])
      },
    },
    undefined,
  )
  check("inspect fetches the child", seen[0] === "ses_child")
  check("inspect reports activity", answer.includes("assistant: use rust"))
})

await run("doubled messages send once", async () => {
  const dataDir = await tempDir()
  const cfg = config({ whatsapp: { enabled: false }, discord: { enabled: false } })
  const relay = await createTransports(cfg, log, {}, { dataDir, guard: createContentGuard(await createDedupeStore(dataDir)) })
  check("mock transport only", relay.transports.every((transport) => transport.name === "mock"))
  const live = await relay.send(envelope("finished a pass"))
  const restored = await relay.send(envelope("finished a pass"))
  check("live event sent", live.length === 1)
  check("restored duplicate skipped", restored.length === 0)
  await relay.stop()

  const restarted = await createTransports(cfg, log, {}, {
    dataDir,
    guard: createContentGuard(await createDedupeStore(dataDir)),
  })
  const afterRestart = await restarted.send(envelope("finished a pass"))
  check("duplicate skipped after a restart", afterRestart.length === 0)
  await restarted.stop()
})

const callback = (text: string, id: string, quotedID?: string) => ({
  id,
  chatID: "me@s.whatsapp.net",
  senderID: "me@s.whatsapp.net",
  text,
  selfChat: true,
  ...(quotedID === undefined ? {} : { quotedID }),
})

await run("two hosts on one auth-state forward and answer each inbound message once", async () => {
  const dir = await tempDir()
  // separate stores and claim files per host, one disk: the live layout
  const host = async () => ({ store: await createCorrelationStore(dir), dedupe: await createDedupeStore(dir) })
  const a = await host()
  const b = await host()
  const base = {
    provider: "whatsapp",
    configPath: join(dir, "config.json"),
    sessions: async () => [{ id: "ses_1", title: "fixer" }],
  }

  // the same inbound message reaches both hosts at once: exactly one forward
  const forwards: string[] = []
  const forward = async (input: { text: string }) => {
    forwards.push(input.text)
  }
  await Promise.all([
    handleInbound(callback("hello", "m-1"), { ...base, ...a, selected: {}, prompt: forward }),
    handleInbound(callback("hello", "m-1"), { ...base, ...b, selected: {}, prompt: forward }),
  ])
  check("exactly one forward", forwards.length === 1, JSON.stringify(forwards))

  // the same button answer reaches both hosts: one ctx.permission.reply, the loser stays silent
  await a.store.add({
    provider: "whatsapp",
    externalUserID: "me@s.whatsapp.net",
    chatID: "me@s.whatsapp.net",
    messageID: "relay-1",
    sessionID: "ses_1",
    type: "permission",
    permissionID: "per_1",
  })
  const replies: string[] = []
  const reply = async (input: { requestID: string; decision: string }) => {
    replies.push(`${input.requestID}:${input.decision}`)
  }
  const click = callback("once", "m-click", "relay-1")
  const winner = await handleInbound(
    { ...click, component: true },
    { ...base, ...a, selected: {}, replyPermission: reply },
  )
  const loser = await handleInbound(
    { ...click, component: true },
    { ...base, ...b, selected: {}, replyPermission: reply },
  )
  check("one permission reply", replies.join(",") === "per_1:once", JSON.stringify(replies))
  check("loser silent", loser === undefined)
  check("winner confirms", winner?.includes("permission per_1 answered") ?? false, String(winner))

  // distinct IDs are distinct messages: each host answers its own
  for (const id of ["per_3", "per_4"]) {
    await a.store.add({
      provider: "whatsapp",
      externalUserID: "me@s.whatsapp.net",
      chatID: "me@s.whatsapp.net",
      messageID: `relay-${id}`,
      sessionID: "ses_1",
      type: "permission",
      permissionID: id,
    })
  }
  const distinct: string[] = []
  const answer = async (input: { requestID: string }) => {
    distinct.push(input.requestID)
  }
  await handleInbound(callback("once", "m-3", "relay-per_3"), { ...base, ...a, selected: {}, replyPermission: answer })
  await handleInbound(callback("reject", "m-4", "relay-per_4"), { ...base, ...b, selected: {}, replyPermission: answer })
  check("distinct answers both processed", distinct.join(",") === "per_3,per_4", JSON.stringify(distinct))

  // the host that delivered the notification wrote the record; the quote is read by the other host
  await a.store.recordNotification("whatsapp", "wam-quoted", "ses_2")
  const quotedTo: string[] = []
  const quoted = {
    ...base,
    sessions: async () => [
      { id: "ses_1", title: "fixer" },
      { id: "ses_2", title: "tester" },
    ],
    selected: { sessionID: "ses_1" },
  }
  const prompt = async (input: { sessionID: string }) => {
    quotedTo.push(input.sessionID)
  }
  await handleInbound(callback("run the tests", "m-quoted", "wam-quoted"), { ...quoted, ...b, prompt })
  check("quoted reply follows the delivering host's record", quotedTo.join(",") === "ses_2", JSON.stringify(quotedTo))

  const forwarded = quotedTo.length
  const refused = await handleInbound(callback("run the tests", "m-unknown", "wam-missing"), { ...quoted, ...b, prompt })
  check("a quote with no record is refused, never forwarded", quotedTo.length === forwarded, String(refused))
})

await run("permission buttons answer truthfully", async () => {
  const dir = await tempDir()
  const store = await createCorrelationStore(dir)
  const deps = {
    store,
    provider: "discord",
    configPath: join(dir, "config.json"),
    selected: {},
    sessions: async () => [{ id: "ses_1", title: "fixer" }],
    prompt: async () => undefined,
  }

  for (const [customID, decision] of [
    ["relay:once", "once"],
    ["relay:always", "always"],
    ["relay:reject", "reject"],
  ] as const) {
    const messageID = `msg-${decision}`
    await store.add({
      provider: "discord",
      externalUserID: "me@s.whatsapp.net",
      chatID: "me@s.whatsapp.net",
      messageID,
      sessionID: "ses_1",
      type: "permission",
      permissionID: `per_${decision}`,
    })
    const calls: string[] = []
    const text = componentText({ id: "i", type: 3, token: "t", data: { custom_id: customID } })
    const answer = await handleInbound(callback(text ?? "", `m-${decision}`, messageID), {
      ...deps,
      replyPermission: async (input: { sessionID: string; requestID: string; decision: string }) => {
        calls.push(`${input.sessionID}|${input.requestID}|${input.decision}`)
      },
    })
    check(`${decision} click reaches the host`, calls.join(",") === `ses_1|per_${decision}|${decision}`, calls.join(","))
    check(`${decision} record settled`, store.get(messageID)?.status === "resolved", String(store.get(messageID)?.status))
    check(`${decision} answer claims success`, answer?.includes(`permission per_${decision} answered`) ?? false, String(answer))
  }

  // the host refuses the reply: no success claim, the prompt stays answerable
  await store.add({
    provider: "discord",
    externalUserID: "me@s.whatsapp.net",
    chatID: "me@s.whatsapp.net",
    messageID: "msg-refused",
    sessionID: "ses_1",
    type: "permission",
    permissionID: "per_refused",
  })
  const failed = await handleInbound(callback("once", "m-refused", "msg-refused"), {
    ...deps,
    replyPermission: async () => {
      throw new Error("host refused the decision")
    },
  })
  check("rejected reply is not called success", failed?.includes("not answered") ?? false, String(failed))
  check("rejected reply claims no ✅", failed?.includes("✅") === false, String(failed))
  check("rejected reply stays pending", store.get("msg-refused")?.status === "pending", String(store.get("msg-refused")?.status))
})

await run("wildcard permission offers once/reject only", async () => {
  const questioned = (data: Record<string, unknown>) =>
    reduce(
      { type: "permission.asked", data: { id: "per_1", sessionID: "ses_1", action: "read", resources: ["*"], ...data } },
      config(),
      "fixer",
    )
  const buttons = (envelope: NonNullable<ReturnType<typeof questioned>>) => {
    const row = permissionButtons(envelope.interaction?.canAlways !== false) as Array<{
      components: Array<{ custom_id?: string }>
    }>
    return row[0]?.components.map((button) => button.custom_id).join(",") ?? ""
  }

  const wildcard = questioned({ save: [] })
  check("wildcard text offers once or reject", wildcard?.text.includes('reply "once" or "reject"') ?? false, String(wildcard?.text))
  check("wildcard text offers no always", wildcard?.text.includes('"once", "always"') === false, String(wildcard?.text))
  check("wildcard interaction refuses always", wildcard?.interaction?.canAlways === false)
  check("wildcard buttons omit Always", wildcard !== null && buttons(wildcard) === "relay:once,relay:reject", wildcard === null ? "no envelope" : buttons(wildcard))

  const dir = await tempDir()
  const store = await createCorrelationStore(dir)
  const calls: string[] = []
  const reply = async (input: { requestID: string; decision: string }) => {
    calls.push(`${input.requestID}:${input.decision}`)
  }
  const deps = {
    store,
    provider: "discord",
    configPath: join(dir, "config.json"),
    selected: {},
    sessions: async () => [{ id: "ses_1", title: "fixer" }],
    replyPermission: reply,
  }
  await store.add({
    provider: "discord",
    externalUserID: "me@s.whatsapp.net",
    chatID: "me@s.whatsapp.net",
    messageID: "relay-wild",
    sessionID: "ses_1",
    type: "permission",
    permissionID: "per_1",
    canAlways: false,
  })

  const refused = await handleInbound(callback("always", "m-always", "relay-wild"), deps)
  check("typed always never reaches the host", calls.length === 0, JSON.stringify(calls))
  check("typed always names the valid decisions", refused?.includes('reply "once" or "reject"') ?? false, String(refused))
  check("typed always keeps the prompt pending", store.get("relay-wild")?.status === "pending")

  await handleInbound(callback("once", "m-once", "relay-wild"), deps)
  check("the offered decision still lands", calls.join(",") === "per_1:once", JSON.stringify(calls))

  const full = questioned({})
  check("save absent keeps the full offer", full?.text.includes('reply "once", "always" or "reject"') ?? false, String(full?.text))
  check("save absent keeps the Always button", full !== null && buttons(full) === "relay:once,relay:always,relay:reject", full === null ? "no envelope" : buttons(full))
})

if (failures.length > 0) {
  console.error(`\n${failures.length} failure(s):`)
  for (const failure of failures) console.error(`- ${failure}`)
  process.exitCode = 1
} else {
  console.log("\nall scenarios passed")
}
