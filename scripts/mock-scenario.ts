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

if (failures.length > 0) {
  console.error(`\n${failures.length} failure(s):`)
  for (const failure of failures) console.error(`- ${failure}`)
  process.exitCode = 1
} else {
  console.log("\nall scenarios passed")
}
