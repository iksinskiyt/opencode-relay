import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pino from "pino"
import { describe, expect, it } from "vitest"
import { configSchema } from "../src/config.js"
import { createContentGuard, createDedupeStore } from "../src/dedupe.js"
import type { Envelope, InboundMessage } from "../src/envelope.js"
import { createCorrelationStore, type CorrelationStore } from "../src/interactions/correlation.js"
import { type Decision, handleInbound, relayCommand, type RelayCommandDeps } from "../src/interactions/inbound.js"
import { dispatched, notifiable, recentActivity, reduce } from "../src/notify.js"
import { permissionButtons } from "../src/providers/discord.js"
import { createTransports } from "../src/router.js"
import { loadSelection, saveSelected } from "../src/selection.js"

const example = JSON.parse(await readFile(new URL("../examples/config.example.json", import.meta.url), "utf8")) as Record<
  string,
  unknown
>
const config = (patch: Record<string, unknown> = {}) => configSchema.parse({ ...example, ...patch })
const tempDir = () => mkdtemp(join(tmpdir(), "relay-scenario-"))
const log = pino({ level: "silent" })

const inbox = (text: string): InboundMessage => ({
  id: `in-${text}`,
  chatID: "me@s.whatsapp.net",
  senderID: "me@s.whatsapp.net",
  text,
  selfChat: true,
})

const envelope = (text: string): Envelope => ({ id: `e-${text}`, category: "passCompleted", text, createdAt: 0 })

const commandDeps = async (
  inspect?: (input: { sessionID: string }) => Promise<string>,
): Promise<RelayCommandDeps & { store: CorrelationStore }> => {
  const dir = await tempDir()
  return {
    store: await createCorrelationStore(dir),
    provider: "whatsapp",
    configPath: join(dir, "config.json"),
    selected: {},
    sessions: async () => [
      { id: "ses_1", title: "fixer" },
      { id: "ses_child", title: "researcher" },
    ],
    ...(inspect === undefined ? {} : { inspect }),
  }
}

describe("scenario: permission -> relay -> answer -> reply", () => {
  it("carries the action and resources, answers through ctx.permission.reply and settles", async () => {
    const cfg = config()
    const prompt = reduce(
      {
        type: "permission.asked",
        data: { id: "per_1", sessionID: "ses_1", action: "write", resources: ["/external/folder"] },
      },
      cfg,
      "fixer",
    )

    expect(prompt).not.toBeNull()
    expect(prompt?.text).toContain("Action: write")
    expect(prompt?.text).toContain("Resource: /external/folder")
    expect(prompt?.text).toContain('"once"')
    expect(prompt?.text).toContain('"always"')
    expect(prompt?.text).toContain('"reject"')
    expect(prompt?.interaction).toEqual({ type: "permission", permissionID: "per_1" })

    const deps = await commandDeps()
    // /relay select picked the session the permission came from
    deps.selected.sessionID = "ses_1"
    await deps.store.add({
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
    const inbound = {
      ...deps,
      replyPermission: async (input: { sessionID: string; requestID: string; decision: Decision }) => {
        replies.push(input)
      },
      prompt: async (input: { sessionID: string; text: string }) => {
        prompts.push(input)
      },
    }

    const answer = await handleInbound(inbox("yes"), inbound)

    expect(replies).toEqual([{ sessionID: "ses_1", requestID: "per_1", decision: "once" }])
    expect(answer).toContain("permission per_1 answered")
    expect(inbound.store.resolve("whatsapp", "me@s.whatsapp.net", "me@s.whatsapp.net")).toBeUndefined()

    // settled: the next free text forwards as a prompt instead of landing on a dead permission
    const next = await handleInbound(inbox("next task"), inbound)

    expect(prompts).toEqual([{ sessionID: "ses_1", text: "next task" }])
    expect(next).toContain("sent to 'fixer'")
  })
})

describe("scenario: subagent dispatch", () => {
  const childStarted = {
    type: "session.created",
    data: { sessionID: "ses_child", parentID: "ses_parent", title: "researcher" },
  }
  const cfg = config({
    notifications: {
      ...(example["notifications"] as Record<string, unknown>),
      categories: {
        ...((example["notifications"] as { categories: Record<string, boolean> }).categories),
        sessionStarted: true,
      },
    },
  })

  it("notifies the spawn once, as the orchestrator's own notice", () => {
    expect(notifiable(childStarted, cfg, "ses_parent")).toBe(false)
    const notice = dispatched(childStarted, cfg, "orchestrator")

    expect(notice?.sessionID).toBe("ses_parent")
    expect(notice?.text).toContain("dispatched a subagent: researcher")
    expect(notice?.text).toContain("/relay inspect ses_child")
  })

  it("drops the child's own passes and relays the orchestrator's final one", () => {
    const childWork = { type: "session.text.ended", data: { sessionID: "ses_child", text: "child conclusion" } }

    expect(notifiable(childWork, cfg, "ses_parent")).toBe(false)
    expect(reduce(childWork, cfg, "researcher", "ses_parent")).toBeNull()

    const finalPass = { type: "session.idle", data: { sessionID: "ses_parent" } }

    expect(notifiable(finalPass, cfg, null)).toBe(true)
    expect(reduce(finalPass, cfg, "orchestrator", null)?.text).toContain("finished its task")
  })

  it("reads the child's recent turns on explicit /relay inspect only", async () => {
    const seen: string[] = []
    const deps = await commandDeps(async ({ sessionID }) => {
      seen.push(sessionID)
      return recentActivity([{ type: "assistant", content: [{ type: "text", text: "use rust" }] }])
    })

    const answer = await relayCommand("inspect ses_child", deps)

    expect(seen).toEqual(["ses_child"])
    expect(answer).toContain("ses_child — researcher")
    expect(answer).toContain("assistant: use rust")
    // reading is on request only: the child's own events stay off the relay
    const childWork = { type: "session.text.ended", data: { sessionID: "ses_child", text: "x" } }
    expect(notifiable(childWork, cfg, "ses_parent")).toBe(false)
  })
})

describe("scenario: auto session selection", () => {
  it("follows the session behind the last real delivery and ignores errors", async () => {
    const dataDir = await tempDir()
    const configPath = join(dataDir, "config.json")
    const selected: { sessionID?: string } = {}
    const relay = await createTransports(
      config({ whatsapp: { enabled: false }, discord: { enabled: false } }),
      log,
      {},
      { dataDir, configPath, selected },
    )

    await relay.send({ ...envelope("finished a pass"), sessionID: "ses_1" })
    expect(selected.sessionID).toBe("ses_1")
    expect(await loadSelection(configPath)).toEqual({ sessionID: "ses_1", source: "auto" })

    // a manual /relay select survives traffic that is not a pass, question or permission
    await saveSelected(configPath, "ses_manual")
    selected.sessionID = "ses_manual"
    await relay.send({ ...envelope("failed"), category: "errors", sessionID: "ses_2" })
    expect(selected.sessionID).toBe("ses_manual")
    expect((await loadSelection(configPath))?.source).toBe("manual")

    // the next pass takes over again: auto-selection follows traffic, it does not freeze
    await relay.send({ ...envelope("picked a branch"), category: "questions", sessionID: "ses_2" })
    expect(selected.sessionID).toBe("ses_2")
    expect(await loadSelection(configPath)).toEqual({ sessionID: "ses_2", source: "auto" })
    await relay.stop()
  })

  it("shows the active session and whether it was auto or manually picked", async () => {
    const dir = await tempDir()
    const configPath = join(dir, "config.json")
    // /relay status reads the real config: copy the example like the other suites
    await writeFile(configPath, await readFile(new URL("../examples/config.example.json", import.meta.url), "utf8"))
    const deps = { provider: "whatsapp", configPath, selected: {} }

    await saveSelected(configPath, "ses_auto", "auto")
    expect(await relayCommand("status", deps)).toContain("session: ses_auto (auto)")

    await saveSelected(configPath, "ses_manual")
    expect(await relayCommand("status", deps)).toContain("session: ses_manual (manual)")
  })
})

describe("scenario: doubled messages", () => {
  it("sends the same text once when a restored batch and a live event repeat it", async () => {
    const dataDir = await tempDir()
    const cfg = config({ whatsapp: { enabled: false }, discord: { enabled: false } })
    const relay = await createTransports(cfg, log, {}, {
      dataDir,
      guard: createContentGuard(await createDedupeStore(dataDir)),
    })

    expect(relay.transports.map((transport) => transport.name)).toEqual(["mock"])
    // the live event, then a restored batch replayed with its own envelope id
    expect(await relay.send({ ...envelope("finished a pass"), id: "live-1" })).toHaveLength(1)
    expect(await relay.send({ ...envelope("finished a pass"), id: "restored-1" })).toHaveLength(0)
    await relay.stop()

    // a restart re-reads the persisted content key, so the replay stays suppressed
    const restarted = await createTransports(cfg, log, {}, {
      dataDir,
      guard: createContentGuard(await createDedupeStore(dataDir)),
    })
    expect(await restarted.send(envelope("finished a pass"))).toHaveLength(0)
    await restarted.stop()
  })
})

describe("scenario: wildcard permission", () => {
  const asked = (data: Record<string, unknown> = {}) =>
    reduce(
      {
        type: "permission.asked",
        data: { id: "per_1", sessionID: "ses_1", action: "read", resources: ["*"], ...data },
      },
      config(),
    )

  /** The Discord row the provider builds for that envelope, as custom_ids. */
  const buttonIDs = (envelope: Envelope): Array<string | undefined> => {
    const row = permissionButtons(envelope.interaction?.canAlways !== false) as Array<{
      components: Array<{ custom_id?: string }>
    }>
    return row[0]?.components.map((button) => button.custom_id) ?? []
  }

  it("offers only once/reject for an unsaveable grant, and refuses a typed always locally", async () => {
    const envelope = asked({ save: [] })
    expect(envelope?.text).toContain('reply "once" or "reject"')
    expect(envelope?.text).not.toContain('"once", "always"')
    expect(envelope?.interaction).toEqual({ type: "permission", permissionID: "per_1", canAlways: false })
    expect(buttonIDs(envelope as Envelope)).toEqual(["relay:once", "relay:reject"])

    // the record index.ts writes for the delivered prompt carries the refusal
    const dir = await tempDir()
    const calls: Array<{ sessionID: string; requestID: string; decision: Decision }> = []
    const d = {
      store: await createCorrelationStore(dir),
      provider: "discord",
      configPath: join(dir, "config.json"),
      selected: {},
      sessions: async () => [{ id: "ses_1", title: "fixer" }],
      replyPermission: async (input: { sessionID: string; requestID: string; decision: Decision }) => {
        calls.push(input)
      },
    }
    await d.store.add({
      provider: "discord",
      externalUserID: "me@s.whatsapp.net",
      chatID: "me@s.whatsapp.net",
      messageID: "msg-1",
      sessionID: "ses_1",
      type: "permission",
      permissionID: "per_1",
      canAlways: false,
    })
    const inbox = (text: string): InboundMessage => ({
      id: `in-${text}`,
      chatID: "me@s.whatsapp.net",
      senderID: "me@s.whatsapp.net",
      text,
      selfChat: true,
    })

    const refused = (await handleInbound(inbox("always"), d)) ?? ""

    // no host call, and the prompt is still answerable
    expect(calls).toEqual([])
    expect(refused).toContain('reply "once" or "reject"')
    expect(d.store.get("msg-1")?.status).toBe("pending")

    const answered = (await handleInbound(inbox("once"), d)) ?? ""

    expect(calls).toEqual([{ sessionID: "ses_1", requestID: "per_1", decision: "once" }])
    expect(answered).toContain("permission per_1 answered")
  })

  it("keeps the full once/always/reject offer when the payload has no save list", () => {
    const envelope = asked()
    expect(envelope?.text).toContain('reply "once", "always" or "reject"')
    expect(envelope?.interaction).toEqual({ type: "permission", permissionID: "per_1" })
    expect(buttonIDs(envelope as Envelope)).toEqual(["relay:once", "relay:always", "relay:reject"])
  })
})
