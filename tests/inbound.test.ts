import { copyFile, mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CommandInvocation } from "@opencode/plugin/promise/command"
import { describe, expect, it, vi } from "vitest"
import { createCommand } from "../src/command.js"
import { createDedupeStore } from "../src/dedupe.js"
import type { InboundMessage } from "../src/envelope.js"
import { createCorrelationStore, type PendingInput } from "../src/interactions/correlation.js"
import { type Decision, type GroupResult, handleInbound, type InboundDeps } from "../src/interactions/inbound.js"
import type { FormApi, FormFieldView } from "../src/pairing.js"
import { getPreferences } from "../src/preferences.js"
import { componentText } from "../src/providers/discord-gateway.js"
import { loadListing, loadSelection, saveListing, saveSelected } from "../src/selection.js"

interface Call {
  readonly url: string
  readonly init: RequestInit
}

/** One call the host's form API received. */
interface FormCall {
  readonly method: "get" | "reply" | "cancel"
  readonly input: {
    readonly sessionID: string
    readonly formID: string
    readonly answer?: Readonly<Record<string, unknown>>
  }
}

const message = (text: string, quotedID?: string): InboundMessage => ({
  id: "m1",
  chatID: "me@s.whatsapp.net",
  senderID: "me@s.whatsapp.net",
  text,
  selfChat: true,
  ...(quotedID === undefined ? {} : { quotedID }),
})

const prompt = (overrides: Partial<PendingInput> = {}): PendingInput => ({
  provider: "whatsapp",
  externalUserID: "me@s.whatsapp.net",
  chatID: "me@s.whatsapp.net",
  messageID: "msg-1",
  sessionID: "ses_1",
  type: "form",
  formID: "frm_1",
  ...overrides,
})

const configPath = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "relay-inbound-"))
  const path = join(dir, "config.json")
  await copyFile(new URL("../examples/config.example.json", import.meta.url), path)
  return path
}

const deps = async (forms: FormApi, path?: string, fetchImpl?: typeof fetch): Promise<InboundDeps> => ({
  store: await createCorrelationStore(await mkdtemp(join(tmpdir(), "relay-store-"))),
  provider: "whatsapp",
  configPath: path ?? (await configPath()),
  selected: {},
  sessions: async () => [{ id: "ses_1", title: "first" }, { id: "ses_2" }],
  forms,
  ...(fetchImpl === undefined ? {} : { fetchImpl }),
})

/**
 * Stands in for `ctx.session.form`: the fields it reports, the calls it records and the error a
 * reply may fail with (the host's client error carries the status in its cause).
 */
const formRecorder = (fields: readonly FormFieldView[] = [], replyError?: Error) => {
  const calls: FormCall[] = []
  const forms: FormApi = {
    create: async () => {
      throw new Error("the relay never creates a form from chat")
    },
    get: async (input) => {
      calls.push({ method: "get", input })
      return { fields }
    },
    reply: async (input) => {
      calls.push({ method: "reply", input })
      if (replyError !== undefined) throw replyError
    },
    cancel: async (input) => {
      calls.push({ method: "cancel", input })
    },
  }
  return { calls, forms }
}

/** A stub fetch for the Discord API calls the relay makes itself. */
const fetchRecorder = (responses: Array<Response>) => {
  const calls: Call[] = []
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    return responses.shift() ?? new Response(null, { status: 204 })
  }) as typeof fetch
  return { calls, fetchImpl }
}

/**
 * Only setTimeout is faked: the handler may do real file reads first, so the clock is advanced only
 * once it has reached its deadline (a fake clock sees nothing registered after it).
 */
const advanceToDeadline = async (ms: number): Promise<void> => {
  const until = Date.now() + 2_000
  while (vi.getTimerCount() === 0 && Date.now() < until) await new Promise((resolve) => setImmediate(resolve))
  await vi.advanceTimersByTimeAsync(ms)
}

/** Stands in for `ctx.permission.reply`. */
const recorder2 = () => {
  const calls: Array<{ sessionID: string; requestID: string; decision: Decision }> = []
  return {
    calls,
    replyPermission: async (input: { sessionID: string; requestID: string; decision: Decision }) => {
      calls.push(input)
    },
  }
}

/** Stands in for `ctx.session.prompt`. */
const recorder3 = () => {
  const calls: Array<{ sessionID: string; text: string }> = []
  return {
    calls,
    prompt: async (input: { sessionID: string; text: string }) => {
      calls.push(input)
    },
  }
}

describe("handleInbound", () => {
  it("answers a single-field form and resolves the prompt", async () => {
    const { calls, forms } = formRecorder([{ key: "answer", type: "string" }])
    const d = await deps(forms)
    await d.store.add(prompt())

    const reply = await handleInbound(message("yes please"), d)

    expect(calls[0]?.method).toBe("get")
    expect(calls[0]?.input).toEqual({ sessionID: "ses_1", formID: "frm_1" })
    expect(calls[1]?.method).toBe("reply")
    expect(calls[1]?.input).toEqual({
      sessionID: "ses_1",
      formID: "frm_1",
      answer: { answer: "yes please" },
    })
    expect(reply).toContain("answered")
    expect(d.store.resolve("whatsapp", "me@s.whatsapp.net", "me@s.whatsapp.net")).toBeUndefined()
  })

  it("answers a form over the host's API, not over HTTP", async () => {
    const { calls: fetches, fetchImpl } = fetchRecorder([])
    const { forms } = formRecorder([{ key: "answer", type: "string" }])
    const d = await deps(forms, undefined, fetchImpl)
    await d.store.add(prompt())

    await handleInbound(message("yes please"), d)

    // the plugin host owns the server connection: the relay speaks no HTTP to it
    expect(fetches).toHaveLength(0)
  })

  it("answers a multi-field form from one numbered line per field", async () => {
    const { calls, forms } = formRecorder([
      { key: "branch", type: "string", required: true },
      { key: "note", type: "string" },
    ])
    const d = await deps(forms)
    await d.store.add(prompt())

    const reply = await handleInbound(message("1: main\n2: ship it"), d)

    expect(calls).toHaveLength(2)
    expect(calls[1]?.input.answer).toEqual({ branch: "main", note: "ship it" })
    expect(reply).toContain("answered (branch, note)")
    expect(d.store.get("msg-1")?.status).toBe("resolved")
  })

  it("accepts field keys instead of numbers", async () => {
    const { calls, forms } = formRecorder([
      { key: "branch", type: "string" },
      { key: "note", type: "string" },
    ])
    const d = await deps(forms)
    await d.store.add(prompt())

    await handleInbound(message("branch: dev\nnote: tonight"), d)

    expect(calls[1]?.input.answer).toEqual({ branch: "dev", note: "tonight" })
  })

  it("answers a select by option letter, label or value, in the form's order", async () => {
    const fields = [
      {
        key: "branch",
        type: "string",
        options: [
          { value: "release", label: "Release" },
          { value: "feature", label: "Feature" },
        ],
      },
    ]
    for (const [answer, expected] of [
      ["a", "release"],
      ["b", "feature"],
      ["Feature", "feature"],
      ["feature", "feature"],
      ["2", "feature"],
    ] as const) {
      const { calls, forms } = formRecorder(fields)
      const d = await deps(forms)
      await d.store.add(prompt())

      await handleInbound(message(answer), d)

      expect(calls[1]?.input.answer).toEqual({ branch: expected })
    }
  })

  it("coerces boolean, number and multiselect values to the form's types", async () => {
    const { calls, forms } = formRecorder([
      { key: "confirm", type: "boolean" },
      { key: "count", type: "integer" },
      { key: "tags", type: "multiselect", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] },
    ])
    const d = await deps(forms)
    await d.store.add(prompt())

    await handleInbound(message("1: yes\n2: 3\n3: a, b"), d)

    expect(calls[1]?.input.answer).toEqual({ confirm: true, count: 3, tags: ["a", "b"] })
  })

  it("asks for the missing fields instead of guessing, and keeps the form pending", async () => {
    const { calls, forms } = formRecorder([
      { key: "first", type: "string", required: true },
      { key: "second", type: "string", required: true },
    ])
    const d = await deps(forms)
    await d.store.add(prompt())

    const reply = (await handleInbound(message("1: only one"), d)) ?? ""

    expect(reply).toContain("one line per field")
    expect(reply).toContain("2. second")
    // only the fields were read: nothing was submitted
    expect(calls).toHaveLength(1)
    expect(d.store.get("msg-1")?.status).toBe("pending")
  })

  it("accumulates one click per field and submits only when the form is complete", async () => {
    const fields = [
      { key: "branch", type: "string", required: true, title: "Branch", options: [{ value: "release", label: "Release" }] },
      { key: "note", type: "string", required: true, title: "Note" },
    ]
    const { calls, forms } = formRecorder(fields)
    const d = await deps(forms)
    await d.store.add(prompt())

    // a button click is just "key: value"; the form needs a second field, so nothing is submitted
    const first = (await handleInbound(message("branch: release"), d)) ?? ""

    expect(first).toContain("still needed")
    expect(first).toContain("2. Note")
    expect(calls).toHaveLength(1)
    expect(d.store.get("msg-1")?.partial).toEqual({ branch: "release" })
    expect(d.store.get("msg-1")?.status).toBe("pending")

    const second = (await handleInbound(message("note: ship it"), d)) ?? ""

    expect(calls[2]?.input.answer).toEqual({ branch: "release", note: "ship it" })
    expect(second).toContain("answered (branch, note)")
    expect(d.store.get("msg-1")?.status).toBe("resolved")
  })

  it("cancels a form through the host's cancel call", async () => {
    const { calls, forms } = formRecorder()
    const d = await deps(forms)
    await d.store.add(prompt())

    const reply = await handleInbound(message("cancel"), d)

    expect(calls[0]?.method).toBe("cancel")
    expect(calls[0]?.input).toEqual({ sessionID: "ses_1", formID: "frm_1" })
    expect(reply).toContain("cancelled")
    expect(d.store.get("msg-1")?.status).toBe("resolved")
  })

  it("cancels a half-answered form and does not answer with what was collected", async () => {
    const fields = [
      { key: "first", type: "string", required: true },
      { key: "second", type: "string", required: true },
    ]
    const { calls, forms } = formRecorder(fields)
    const d = await deps(forms)
    await d.store.add(prompt())

    await handleInbound(message("1: only one"), d)
    const reply = (await handleInbound(message("cancel"), d)) ?? ""

    expect(reply).toContain("cancelled")
    expect(calls[1]?.method).toBe("cancel")
    // no reply call ever happened: a cancelled form submits nothing
    expect(calls.some((call) => call.method === "reply")).toBe(false)
    expect(d.store.get("msg-1")?.status).toBe("resolved")
  })

  it("reports a rejected answer and keeps the form pending for another try", async () => {
    const { forms } = formRecorder([{ key: "answer", type: "string" }], new Error("UnexpectedStatus: 400"))
    const d = await deps(forms)
    await d.store.add(prompt())

    const reply = await handleInbound(message("nope"), d)

    expect(reply).toContain("not answered")
    expect(reply).toContain("400")
    expect(d.store.get("msg-1")?.status).toBe("pending")
  })

  it("calls an expired prompt expired instead of forwarding the answer as a prompt", async () => {
    let clock = 1_000
    const store = await createCorrelationStore(await mkdtemp(join(tmpdir(), "relay-store-")), () => clock)
    const { forms } = formRecorder()
    const host = recorder3()
    const d = { ...(await deps(forms)), store, prompt: host.prompt }
    await store.add(prompt(), 500)
    clock += 600

    const reply = (await handleInbound(message("1: stale answer"), d)) ?? ""

    expect(reply).toContain("expired")
    expect(reply).toContain("frm_1")
    expect(host.calls).toEqual([])
  })

  it("answers the form a quoted reply points at, not the newest one", async () => {
    const { calls, forms } = formRecorder([{ key: "answer", type: "string" }])
    const d = await deps(forms)
    await d.store.add(prompt())
    await d.store.add(prompt({ messageID: "msg-2", formID: "frm_2" }))

    await handleInbound(message("the first one", "msg-1"), d)

    expect(calls[1]?.input).toEqual({
      sessionID: "ses_1",
      formID: "frm_1",
      answer: { answer: "the first one" },
    })
    expect(d.store.get("msg-1")?.status).toBe("resolved")
    expect(d.store.get("msg-2")?.status).toBe("pending")
  })

  it("does not forward an answer that quotes an already settled prompt", async () => {
    const { forms } = formRecorder()
    const host = recorder3()
    const d = { ...(await deps(forms)), prompt: host.prompt }
    await d.store.add(prompt())
    await d.store.complete("msg-1")

    const reply = (await handleInbound(message("1: late", "msg-1"), d)) ?? ""

    expect(reply).toContain("already resolved")
    expect(host.calls).toEqual([])
  })

  it("answers a permission through the plugin host", async () => {
    const { forms } = formRecorder()
    const host = recorder2()
    const d = { ...(await deps(forms)), replyPermission: host.replyPermission }
    await d.store.add(prompt({ type: "permission", formID: undefined, permissionID: "per_1" }))

    await handleInbound(message("no"), d)

    expect(host.calls).toEqual([{ sessionID: "ses_1", requestID: "per_1", decision: "reject" }])
    expect(d.store.get("msg-1")?.status).toBe("resolved")
  })

  it("settles every mirrored prompt of a permission, so the next message forwards again", async () => {
    const { forms } = formRecorder()
    const host = recorder2()
    const chat = recorder3()
    const d = {
      ...(await deps(forms)),
      sessions: async () => [{ id: "ses_1", title: "first" }],
      replyPermission: host.replyPermission,
      prompt: chat.prompt,
    }
    await d.store.add(prompt({ type: "permission", formID: undefined, permissionID: "per_1" }))
    await d.store.add(
      prompt({ messageID: "msg-2", provider: "discord", type: "permission", formID: undefined, permissionID: "per_1" }),
    )

    expect(await handleInbound(message("yes"), d)).toContain("answered")
    expect(d.store.get("msg-1")?.status).toBe("resolved")
    expect(d.store.get("msg-2")?.status).toBe("resolved")

    // the permission is gone from both transports: ordinary text is a prompt, not a stale answer
    expect(await handleInbound(message("run the tests"), d)).toContain("sent to 'first'")
    expect(chat.calls).toEqual([{ sessionID: "ses_1", text: "run the tests" }])
  })

  it("treats an unclear permission answer as a reject", async () => {
    const { forms } = formRecorder()
    const host = recorder2()
    const d = { ...(await deps(forms)), replyPermission: host.replyPermission }
    await d.store.add(prompt({ type: "permission", formID: undefined, permissionID: "per_1" }))

    await handleInbound(message("banana"), d)

    expect(host.calls[0]?.decision).toBe("reject")
  })

  it("uses the selected session when the prompt has none", async () => {
    const { forms } = formRecorder()
    const host = recorder2()
    const d = { ...(await deps(forms)), replyPermission: host.replyPermission }
    d.selected.sessionID = "ses_9"
    await d.store.add(prompt({ sessionID: "", type: "permission", formID: undefined, permissionID: "per_1" }))

    await handleInbound(message("yes"), d)

    expect(host.calls[0]).toEqual({ sessionID: "ses_9", requestID: "per_1", decision: "once" })
  })

  it("says what to do when a permission reply has no host or session", async () => {
    const { forms } = formRecorder()
    const d = await deps(forms)
    await d.store.add(prompt({ type: "permission", formID: undefined, permissionID: "per_1" }))
    expect(await handleInbound(message("yes"), d)).toContain("plugin host")

    const host = recorder2()
    const withHost = { ...(await deps(forms)), replyPermission: host.replyPermission }
    await withHost.store.add(prompt({ sessionID: "", type: "permission", formID: undefined, permissionID: "per_2" }))
    expect(await handleInbound(message("yes"), withHost)).toContain("sessionID")
  })

  it("forwards a plain message to the only active session", async () => {
    const { calls, forms } = formRecorder()
    const host = recorder3()
    const d = {
      ...(await deps(forms)),
      sessions: async () => [{ id: "ses_1", title: "first" }],
      prompt: host.prompt,
    }

    expect(await handleInbound(message("run the tests"), d)).toBe("🤖 Relay · *first*\nsent to 'first'")
    expect(host.calls).toEqual([{ sessionID: "ses_1", text: "run the tests" }])
    expect(calls).toHaveLength(0)
  })

  it("remembers a forwarded prompt as the auto-selected session", async () => {
    const path = await configPath()
    const { forms } = formRecorder()
    const host = recorder3()
    const d = { ...(await deps(forms, path)), prompt: host.prompt }
    d.selected.sessionID = "ses_2"

    expect(await handleInbound(message("hello from the phone"), d)).toContain("sent to")

    // the prompt traffic makes this the session the next answer belongs to, in both hosts
    expect(await loadSelection(path)).toEqual({ sessionID: "ses_2", source: "auto" })
  })

  it("forwards a quoted reply to the session the notification came from and retargets selection", async () => {
    const path = await configPath()
    const { forms } = formRecorder()
    const host = recorder3()
    const d = { ...(await deps(forms, path)), prompt: host.prompt }
    await d.store.recordNotification("whatsapp", "wam-1", "ses_2")

    const reply = await handleInbound(message("run the tests", "wam-1"), d)

    expect(host.calls).toEqual([{ sessionID: "ses_2", text: "run the tests" }])
    expect(reply).toContain("sent to")
    expect(await loadSelection(path)).toEqual({ sessionID: "ses_2", source: "auto" })
  })

  it("refuses a quoted reply to a notification whose session is no longer active", async () => {
    const { forms } = formRecorder()
    const host = recorder3()
    const d = { ...(await deps(forms)), prompt: host.prompt }
    d.sessions = async () => [{ id: "ses_1", title: "first" }]
    await d.store.recordNotification("whatsapp", "wam-2", "ses_gone")

    const reply = (await handleInbound(message("run the tests", "wam-2"), d)) ?? ""

    // never swapped for a live session: an answer for a dead agent must not wake another one
    expect(host.calls).toEqual([])
    expect(reply).toContain("nothing sent")
    expect(reply).toContain("ses_gone")
  })

  it("refuses a quoted reply when the quoted message has no record at all", async () => {
    const { forms } = formRecorder()
    const host = recorder3()
    const d = { ...(await deps(forms)), prompt: host.prompt }
    d.selected.sessionID = "ses_2"

    const reply = (await handleInbound(message("run the tests", "wam-unknown"), d)) ?? ""

    expect(host.calls).toEqual([])
    expect(reply).toContain("no record for the quoted message")
  })

  it("sends to the selected session even when several are active", async () => {
    const { forms } = formRecorder()
    const host = recorder3()
    const d = { ...(await deps(forms)), prompt: host.prompt }
    d.selected.sessionID = "ses_2"

    expect(await handleInbound(message("try again"), d)).toBe("🤖 Relay · *ses_2*\nsent to 'ses_2'")
    expect(host.calls).toEqual([{ sessionID: "ses_2", text: "try again" }])
  })

  it("asks which session when more than one is active and none is selected", async () => {
    const { forms } = formRecorder()
    const host = recorder3()
    const d = { ...(await deps(forms)), prompt: host.prompt }

    const reply = await handleInbound(message("hello?"), d)

    expect(reply).toContain("/relay select")
    expect(reply).toContain("ses_1 — first")
    expect(host.calls).toEqual([])
  })

  it("never forwards into a session the host does not list (archived or gone)", async () => {
    const { forms } = formRecorder()
    const host = recorder3()
    const d = { ...(await deps(forms)), prompt: host.prompt }
    d.selected.sessionID = "ses_gone"

    expect(await handleInbound(message("still there?"), d)).toContain("/relay select")
    expect(host.calls).toEqual([])
  })

  it("sends nothing when there is no active session", async () => {
    const { forms } = formRecorder()
    const host = recorder3()
    const d = { ...(await deps(forms)), sessions: async () => [], prompt: host.prompt }

    expect(await handleInbound(message("anyone?"), d)).toContain("no active session")
    expect(host.calls).toEqual([])
  })

  it("caps a pasted prompt so one message cannot become a huge model request", async () => {
    const { forms } = formRecorder()
    const host = recorder3()
    const d = {
      ...(await deps(forms)),
      sessions: async () => [{ id: "ses_1", title: "first" }],
      prompt: host.prompt,
    }

    await handleInbound(message("x".repeat(5_000)), d)

    expect(host.calls[0]?.text.length).toBe(2_000)
  })

  it("creates the relay group once and reports a creation failure", async () => {
    const { forms } = formRecorder()
    const d = await deps(forms)

    expect(await handleInbound(message("/relay group"), d)).toBe("🤖 Relay\ngroup layout needs the whatsapp transport")

    const created = {
      ...d,
      group: async () => ({ jid: "1203630@g.us", created: true, subject: "Relay" }),
    }
    const reply = (await handleInbound(message("/relay group"), created)) ?? ""
    expect(reply).toContain('created group "Relay" (1203630@g.us); notifications go there from now on')
    expect(reply).toContain("WhatsApp limitation of linked devices")

    const reused = { ...d, group: async () => ({ jid: "1203630@g.us", created: false, subject: "Relay" }) }
    expect(await handleInbound(message("/relay group"), reused)).toContain("reusing group")

    const failed = {
      ...d,
      group: async (): Promise<GroupResult> => {
        throw new Error("whatsapp not connected: link the device first")
      },
    }
    expect(await handleInbound(message("/relay group"), failed)).toBe(
      "🤖 Relay\ngroup layout failed: whatsapp not connected: link the device first",
    )
  })

  it("lists sessions from the plugin host", async () => {
    const { calls, forms } = formRecorder()
    const d = await deps(forms)

    const reply = await handleInbound(message("/relay sessions"), d)

    expect(reply).toContain("ses_1 — first")
    expect(reply).toContain("ses_2")
    expect(calls).toHaveLength(0)
  })

  it("answers a session list that never resolves instead of hanging", async () => {
    const { forms } = formRecorder()
    // no selected session, so the identity line needs no second host call: one deadline, one answer
    const d = { ...(await deps(forms)), sessions: () => new Promise<never>(() => {}) }

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const pending = handleInbound(message("/relay sessions"), d)
      await advanceToDeadline(10_000)
      expect(await pending).toContain("relay: session list timed out after 10000ms")
    } finally {
      vi.useRealTimers()
    }
  })

  it("answers /relay help with every subcommand and the current values", async () => {
    const { forms } = formRecorder()
    const d = await deps(forms)

    const reply = (await handleInbound(message("/relay help"), d)) ?? ""

    for (const name of ["status", "sessions", "select", "notifications", "model", "pair", "group", "help"]) {
      expect(reply).toContain(`/relay ${name}`)
    }
    expect(reply).toContain("current: provider whatsapp, preset all, mode batch, model none")
  })

  it("answers an unknown subcommand with usage instead of silence", async () => {
    const { forms } = formRecorder()
    const d = await deps(forms)

    expect(await handleInbound(message("/relay nonsense"), d)).toContain("commands: /relay status")
    expect(await handleInbound(message("/relay"), d)).toContain("commands: /relay status")
  })

  it("builds the bot install URL from the token's own app id and never echoes the token", async () => {
    const { calls: fetches, fetchImpl } = fetchRecorder([new Response(JSON.stringify({ id: "app_1" }), { status: 200 })])
    const { forms } = formRecorder()
    const d = {
      ...(await deps(forms, undefined, fetchImpl)),
      pairing: { env: { DISCORD_BOT_TOKEN: "tok-secret" } },
    }

    const reply = (await handleInbound(message("/relay invite discord"), d)) ?? ""

    expect(fetches[0]?.url).toBe("https://discord.com/api/v10/users/@me")
    expect(reply).toContain(
      "https://discord.com/oauth2/authorize?client_id=app_1&permissions=101376&scope=bot+applications.commands",
    )
    expect(reply).toContain("bot + applications.commands")
    expect(reply).not.toContain("tok-secret")
  })

  it("fails the invite cleanly when the token is missing or rejected", async () => {
    const { fetchImpl } = fetchRecorder([new Response("401: Unauthorized", { status: 401 })])
    const { forms } = formRecorder()
    const missing = { ...(await deps(forms, undefined, fetchImpl)), pairing: { env: {} } }
    expect(await handleInbound(message("/relay invite"), missing)).toContain("DISCORD_BOT_TOKEN")

    const rejected = { ...(await deps(forms, undefined, fetchImpl)), pairing: { env: { DISCORD_BOT_TOKEN: "bad" } } }
    expect(await handleInbound(message("/relay invite"), rejected)).toContain("rejected (401)")

    expect(await handleInbound(message("/relay invite whatsapp"), missing)).toContain("usage: /relay invite [discord]")
  })

  it("gives up on a Discord invite lookup that never answers", async () => {
    const { forms } = formRecorder()
    const hang = (async () => new Promise<Response>(() => {})) as typeof fetch
    const d = { ...(await deps(forms, undefined, hang)), pairing: { env: { DISCORD_BOT_TOKEN: "tok" } } }

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const pending = handleInbound(message("/relay invite discord"), d)
      await advanceToDeadline(10_000)
      expect(await pending).toContain("timed out after 10000ms")
    } finally {
      vi.useRealTimers()
    }
  })

  it("answers a failing command on the transport path instead of going silent", async () => {
    const { forms } = formRecorder()
    const d = await deps(forms, join(tmpdir(), "relay-inbound-missing", "config.json"))

    expect(await handleInbound(message("/relay help"), d)).toContain("relay: ")
  })

  it("remembers the selected session", async () => {
    const { forms } = formRecorder()
    const d = await deps(forms)

    expect(await handleInbound(message("/relay select ses_2"), d)).toBe("🤖 Relay · *ses_2*\nselected ses_2")
    expect(d.selected.sessionID).toBe("ses_2")
  })

  it("numbers the session list and resolves the number against the last listing", async () => {
    const { forms } = formRecorder()
    const d = { ...(await deps(forms)), sessions: async () => [{ id: "ses_1", title: "first" }, { id: "ses_2", title: "second" }] }

    expect(await handleInbound(message("/relay sessions"), d)).toContain("1. ses_1 — first\n2. ses_2 — second")
    expect(await handleInbound(message("/relay select 2"), d)).toContain("selected ses_2 — second")
    expect(d.selected.sessionID).toBe("ses_2")
  })

  it("resolves a number against a stale listing from the other host", async () => {
    const path = await configPath()
    const { forms } = formRecorder()
    const d = await deps(forms, path)
    // the other host printed three sessions; this host now lists two
    await saveListing(path, [{ id: "ses_a", title: "a" }, { id: "ses_b" }, { id: "ses_c" }])

    expect(await handleInbound(message("/relay select 3"), d)).toContain("selected ses_c")
    expect(d.selected.sessionID).toBe("ses_c")
  })

  it("answers an out-of-range number with usage and a fresh list, which re-anchors the numbers", async () => {
    const path = await configPath()
    const { forms } = formRecorder()
    const d = await deps(forms, path)
    await saveListing(path, [{ id: "ses_a" }])

    const reply = (await handleInbound(message("/relay select 9"), d)) ?? ""
    expect(reply).toContain("usage: /relay select")
    expect(reply).toContain("1. ses_1 — first")
    expect(await loadListing(path)).toEqual([{ id: "ses_1", title: "first" }, { id: "ses_2" }])
  })

  it("forwards to a selection made in the other host (TUI command, phone inbound)", async () => {
    const path = await configPath()
    const { forms } = formRecorder()
    const host = recorder3()
    const sessions = async () => [{ id: "ses_1", title: "first" }, { id: "ses_2", title: "second" }]
    const d = { ...(await deps(forms, path)), sessions, prompt: host.prompt }
    const command = createCommand({
      configPath: path,
      provider: "whatsapp",
      selected: {},
      sessions,
      pending: () => ({ sessions: 0, items: 0 }),
      reply: async () => undefined,
    })

    // host A: the TUI command, with its own empty `selected` memory
    await command.execute({ sessionID: "ses_tui", prompt: { text: "select 2" }, delivery: "queue" } as CommandInvocation)
    // host B: the transport inbound, a separate process with a separate `selected`
    expect(await handleInbound(message("hello from the phone"), d)).toBe("🤖 Relay · *second*\nsent to 'second'")
    expect(host.calls).toEqual([{ sessionID: "ses_2", text: "hello from the phone" }])
  })

  it("falls back to the list when the persisted selection is gone", async () => {
    const path = await configPath()
    const { forms } = formRecorder()
    const host = recorder3()
    const d = { ...(await deps(forms, path)), prompt: host.prompt }
    await saveSelected(path, "ses_archived")

    const reply = (await handleInbound(message("still there?"), d)) ?? ""

    expect(reply).toContain("/relay select")
    expect(host.calls).toEqual([])
  })

  it("toggles a notification category in config.json", async () => {
    const path = await configPath()
    const { forms } = formRecorder()
    const d = await deps(forms, path)

    expect(await handleInbound(message("/relay notifications errors off"), d)).toContain("errors: off")

    const config = JSON.parse(await readFile(path, "utf8")) as { notifications: { categories: { errors: boolean } } }
    expect(config.notifications.categories.errors).toBe(false)
    expect((await getPreferences(path)).categories.errors).toBe(false)
  })

  it("shows and sets the notification mode", async () => {
    const path = await configPath()
    const { forms } = formRecorder()
    const d = await deps(forms, path)

    const shown = await handleInbound(message("/relay notifications"), d)
    expect(shown).toContain("mode: batch")

    expect(await handleInbound(message("/relay notifications mode immediate"), d)).toContain("mode: immediate")
    expect((await getPreferences(path)).mode).toBe("immediate")
  })

  it("sets the notification preset", async () => {
    const path = await configPath()
    const { forms } = formRecorder()
    const d = await deps(forms, path)

    expect(await handleInbound(message("/relay notifications preset important"), d)).toContain("preset: important")
    expect((await getPreferences(path)).preset).toBe("important")
    expect(await handleInbound(message("/relay notifications preset nope"), d)).toContain("preset must be")
  })
})

describe("answers, free text and dead forms", () => {
  const select = [
    { key: "branch", type: "string", options: [{ value: "release", label: "Release" }, { value: "feature", label: "Feature" }] },
  ]

  it("names the session on the first line of an answer", async () => {
    const { forms } = formRecorder([{ key: "answer", type: "string" }])
    const d = await deps(forms)
    await d.store.add(prompt())

    const reply = (await handleInbound(message("yes please"), d)) ?? ""

    expect(reply.split("\n")[0]).toBe("🤖 Relay · *first*")
    expect(reply).toContain("answered (answer)")
  })

  it("names an untitled session by its id, so the answer is never ambiguous", async () => {
    const { forms } = formRecorder()
    const d = await deps(forms)
    d.selected.sessionID = "ses_2"

    expect((await handleInbound(message("/relay select ses_2"), d))?.split("\n")[0]).toBe("🤖 Relay · *ses_2*")
  })

  it("takes typed text for a field whose options do not match", async () => {
    const { calls, forms } = formRecorder(select)
    const d = await deps(forms)
    await d.store.add(prompt())

    const reply = (await handleInbound(message("hotfix-42"), d)) ?? ""

    // the host takes strings, so the typed answer goes through instead of a "not one of" error
    expect(calls[1]?.input.answer).toEqual({ branch: "hotfix-42" })
    expect(reply).toContain("answered")
  })

  it('reads "Other: <text>" as the answer itself, even when it looks like an option', async () => {
    const { calls, forms } = formRecorder(select)
    const d = await deps(forms)
    await d.store.add(prompt())

    await handleInbound(message("Other: a"), d)

    expect(calls[1]?.input.answer).toEqual({ branch: "a" })
  })

  it("keeps a multiselect part that matches no option, as typed", async () => {
    const { calls, forms } = formRecorder([
      { key: "tags", type: "multiselect", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] },
    ])
    const d = await deps(forms)
    await d.store.add(prompt())

    await handleInbound(message("a, custom-tag"), d)

    expect(calls[1]?.input.answer).toEqual({ tags: ["a", "custom-tag"] })
  })

  it("says what it could not read, and how to retry", async () => {
    const { forms } = formRecorder([
      { key: "first", type: "string", required: true },
      { key: "second", type: "string", required: true },
    ])
    const d = await deps(forms)
    await d.store.add(prompt())

    const reply = (await handleInbound(message("just some prose"), d)) ?? ""

    expect(reply).toContain("could not read that as an answer")
    expect(reply).toContain('"1: <answer>"')
    expect(d.store.get("msg-1")?.status).toBe("pending")
  })

  it("calls a form that is gone already answered, in one clean line", async () => {
    // the host's client error carries the status in its cause, as a 404 does
    const { calls, forms } = formRecorder(
      [{ key: "answer", type: "string" }],
      new Error("UnexpectedStatus: 404", { cause: { status: 404 } }),
    )
    const d = await deps(forms)
    await d.store.add(prompt())

    const reply = (await handleInbound(message("main"), d)) ?? ""

    expect(calls[1]?.method).toBe("reply")
    expect(reply).toContain("form frm_1 is already answered or cancelled elsewhere")
    expect(reply).not.toContain("⚠️")
    expect(reply.match(/⌛/g)).toHaveLength(1)
    expect(d.store.get("msg-1")?.status).toBe("resolved")
    // the dead record must not answer a second reply
    expect(d.store.resolve("whatsapp", "me@s.whatsapp.net", "me@s.whatsapp.net")).toBeUndefined()
  })

  it("calls a form that is gone already answered when the host names the status only", async () => {
    const { forms } = formRecorder([{ key: "answer", type: "string" }], new Error("UnexpectedStatus: 404"))
    const d = await deps(forms)
    await d.store.add(prompt())

    const reply = (await handleInbound(message("main"), d)) ?? ""

    expect(reply).toContain("form frm_1 is already answered or cancelled elsewhere")
    expect(d.store.get("msg-1")?.status).toBe("resolved")
  })
})

describe("cross-host inbound claim", () => {
  /** Two plugin hosts sharing one auth-state directory: separate stores, one disk. */
  const hosts = async () => {
    const dir = await mkdtemp(join(tmpdir(), "relay-claim-"))
    return { hostA: await createDedupeStore(dir), hostB: await createDedupeStore(dir) }
  }

  /**
   * Two full hosts on one data dir: each has its own correlation store and claim files, both read
   * and write the same disk, the way two plugin hosts on one auth-state actually run.
   */
  const twoHosts = async () => {
    const dir = await mkdtemp(join(tmpdir(), "relay-claim-"))
    const path = join(dir, "config.json")
    await copyFile(new URL("../examples/config.example.json", import.meta.url), path)
    const host = async () => ({ store: await createCorrelationStore(dir), dedupe: await createDedupeStore(dir) })
    return { hostA: await host(), hostB: await host(), path }
  }

  it("handles the same inbound message once across two hosts", async () => {
    const { hostA, hostB } = await hosts()
    const { forms } = formRecorder()
    const first = recorder3()
    const second = recorder3()
    const base = await deps(forms)
    base.selected.sessionID = "ses_1"
    const msg = { ...message("hello"), id: "m-1" }

    await handleInbound(msg, { ...base, prompt: first.prompt, dedupe: hostA })
    const loser = await handleInbound(msg, { ...base, prompt: second.prompt, dedupe: hostB })

    expect(first.calls).toEqual([{ sessionID: "ses_1", text: "hello" }])
    expect(second.calls).toEqual([])
    expect(loser).toBeUndefined()
  })

  it("handles different inbound messages on their own host", async () => {
    const { hostA, hostB } = await hosts()
    const { forms } = formRecorder()
    const first = recorder3()
    const second = recorder3()
    const base = await deps(forms)
    base.selected.sessionID = "ses_1"

    await handleInbound({ ...message("one"), id: "m-1" }, { ...base, prompt: first.prompt, dedupe: hostA })
    await handleInbound({ ...message("two"), id: "m-2" }, { ...base, prompt: second.prompt, dedupe: hostB })

    expect(first.calls).toEqual([{ sessionID: "ses_1", text: "one" }])
    expect(second.calls).toEqual([{ sessionID: "ses_1", text: "two" }])
  })

  it("frees the claim when handling throws, so another host can take the message", async () => {
    const { hostA, hostB } = await hosts()
    const { forms } = formRecorder()
    const base = await deps(forms)
    base.selected.sessionID = "ses_1"
    const broken = {
      ...base.store,
      resolve: (): never => {
        throw new Error("state read failed")
      },
    }
    const msg = { ...message("hello"), id: "m-1" }

    await expect(handleInbound(msg, { ...base, store: broken, dedupe: hostA })).rejects.toThrow("state read failed")

    // the claim is gone: a second host handles the same message instead of dropping it
    const second = recorder3()
    await handleInbound(msg, { ...base, prompt: second.prompt, dedupe: hostB })
    expect(second.calls).toEqual([{ sessionID: "ses_1", text: "hello" }])
  })

  it("forwards one inbound message once when two hosts share the data dir", async () => {
    const { hostA, hostB, path } = await twoHosts()
    const { forms } = formRecorder()
    const first = recorder3()
    const second = recorder3()
    const base = await deps(forms, path)
    const msg = { ...message("hello"), id: "m-1" }

    // both hosts see the same message at once: the disk claim decides, before either forwards
    await Promise.all([
      handleInbound(msg, { ...base, ...hostA, selected: { sessionID: "ses_1" }, prompt: first.prompt }),
      handleInbound(msg, { ...base, ...hostB, selected: { sessionID: "ses_1" }, prompt: second.prompt }),
    ])

    expect([...first.calls, ...second.calls]).toEqual([{ sessionID: "ses_1", text: "hello" }])
  })

  it("follows a quoted notification recorded by the other host", async () => {
    const { hostA, hostB, path } = await twoHosts()
    const { forms } = formRecorder()
    const host = recorder3()
    const base = await deps(forms, path)
    // the host that delivered the message wrote the record; the quote is read by the other one
    await hostA.store.recordNotification("whatsapp", "wam-peer", "ses_2")

    const message1 = { ...message("run the tests", "wam-peer"), id: "m-peer" }
    const reply = (await handleInbound(message1, { ...base, ...hostB, prompt: host.prompt })) ?? ""

    expect(host.calls).toEqual([{ sessionID: "ses_2", text: "run the tests" }])
    expect(reply).toContain("sent to")
  })

  it("answers one permission click once when two hosts share the data dir", async () => {
    const { hostA, hostB, path } = await twoHosts()
    const { forms } = formRecorder()
    const first = recorder2()
    const second = recorder2()
    const base = await deps(forms, path)
    await hostA.store.add(prompt({ type: "permission", formID: undefined, permissionID: "per_1" }))
    const click = { ...message("once"), id: "m-click", component: true }

    const winner = await handleInbound(click, {
      ...base,
      ...hostA,
      selected: { sessionID: "ses_1" },
      replyPermission: first.replyPermission,
    })
    const loser = await handleInbound(click, {
      ...base,
      ...hostB,
      selected: { sessionID: "ses_1" },
      replyPermission: second.replyPermission,
    })

    expect(first.calls).toEqual([{ sessionID: "ses_1", requestID: "per_1", decision: "once" }])
    expect(second.calls).toEqual([])
    expect(winner).toContain("permission per_1 answered")
    expect(loser).toBeUndefined()
  })

  it("processes permission answers with different IDs on their own host", async () => {
    const { hostA, hostB, path } = await twoHosts()
    const { forms } = formRecorder()
    const first = recorder2()
    const second = recorder2()
    const base = await deps(forms, path)
    await hostA.store.add(prompt({ type: "permission", formID: undefined, permissionID: "per_1" }))
    await hostA.store.add(
      prompt({ messageID: "msg-2", type: "permission", formID: undefined, permissionID: "per_2" }),
    )

    // each click quotes its own prompt, so both land on the permission they name
    await handleInbound(
      { ...message("once", "msg-1"), id: "m-1" },
      { ...base, ...hostA, selected: { sessionID: "ses_1" }, replyPermission: first.replyPermission },
    )
    await handleInbound(
      { ...message("yes", "msg-2"), id: "m-2" },
      { ...base, ...hostB, selected: { sessionID: "ses_1" }, replyPermission: second.replyPermission },
    )

    expect(first.calls).toEqual([{ sessionID: "ses_1", requestID: "per_1", decision: "once" }])
    expect(second.calls).toEqual([{ sessionID: "ses_1", requestID: "per_2", decision: "once" }])
  })
})

describe("permission buttons", () => {
  it("does not forward a stale button decision as a chat prompt", async () => {
    const { forms } = formRecorder()
    const host = recorder3()
    const d = { ...(await deps(forms)), prompt: host.prompt }

    const reply = (await handleInbound({ ...message("once"), component: true }, d)) ?? ""

    expect(host.calls).toEqual([])
    expect(reply).toContain("nothing left to answer")
  })

  it("refuses always when the host offered none, naming the valid decisions", async () => {
    const { forms } = formRecorder()
    const host = recorder2()
    const d = { ...(await deps(forms)), replyPermission: host.replyPermission }
    await d.store.add(prompt({ type: "permission", formID: undefined, permissionID: "per_1", canAlways: false }))

    const reply = (await handleInbound(message("always"), d)) ?? ""

    expect(host.calls).toEqual([])
    expect(reply).toContain('reply "once" or "reject"')
    expect(d.store.get("msg-1")?.status).toBe("pending")
  })

  it("answers a permission button click through the host and settles the prompt", async () => {
    const { forms } = formRecorder()
    const host = recorder2()
    const d = { ...(await deps(forms)), replyPermission: host.replyPermission }
    await d.store.add(prompt({ type: "permission", formID: undefined, permissionID: "per_1" }))

    // "once" is what componentText yields for custom_id "relay:once"
    const reply = (await handleInbound({ ...message("once"), component: true }, d)) ?? ""

    expect(host.calls).toEqual([{ sessionID: "ses_1", requestID: "per_1", decision: "once" }])
    expect(reply).toContain("permission per_1 answered")
    expect(d.store.get("msg-1")?.status).toBe("resolved")
  })

  it("answers a once, always and reject click through the host and settles the prompt", async () => {
    for (const [customID, decision] of [
      ["relay:once", "once"],
      ["relay:always", "always"],
      ["relay:reject", "reject"],
    ] as const) {
      const { forms } = formRecorder()
      const host = recorder2()
      const d = { ...(await deps(forms)), replyPermission: host.replyPermission }
      await d.store.add(prompt({ type: "permission", formID: undefined, permissionID: "per_1" }))
      // exactly what discord.ts hands to handleInbound for a button interaction
      const text = componentText({ id: "i1", type: 3, token: "t", data: { custom_id: customID } })

      const reply = (await handleInbound({ ...message(text ?? ""), component: true }, d)) ?? ""

      expect(text).toBe(decision)
      expect(host.calls).toEqual([{ sessionID: "ses_1", requestID: "per_1", decision }])
      expect(reply).toContain("permission per_1 answered")
      expect(d.store.get("msg-1")?.status).toBe("resolved")
    }
  })

  it("says the permission was not answered when the host rejects the decision", async () => {
    const { forms } = formRecorder()
    const calls: Array<{ sessionID: string; requestID: string; decision: Decision }> = []
    const d = {
      ...(await deps(forms)),
      replyPermission: async (input: { sessionID: string; requestID: string; decision: Decision }) => {
        calls.push(input)
        throw new Error("host refused the decision")
      },
    }
    await d.store.add(prompt({ type: "permission", formID: undefined, permissionID: "per_1" }))
    const text = componentText({ id: "i1", type: 3, token: "t", data: { custom_id: "relay:once" } })

    const reply = (await handleInbound({ ...message(text ?? ""), component: true }, d)) ?? ""

    expect(calls).toHaveLength(1)
    expect(reply).toContain("not answered")
    expect(reply).not.toContain("✅")
    // a failed reply keeps the prompt answerable, so the user can try another decision
    expect(d.store.get("msg-1")?.status).toBe("pending")
  })
})
