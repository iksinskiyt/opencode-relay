import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pino from "pino"
import { describe, expect, it } from "vitest"
import { configSchema } from "../src/config.js"
import { createHeldStore, HELD_LIMIT, HELD_TEXT_LIMIT, HELD_TTL_MS } from "../src/held.js"
import { reduce } from "../src/notify.js"

const example = JSON.parse(await readFile(new URL("../examples/config.example.json", import.meta.url), "utf8"))
const log = pino({ level: "silent" })

const store = async (dir?: string) => {
  const root = dir ?? (await mkdtemp(join(tmpdir(), "relay-held-")))
  return { dir: root, held: await createHeldStore(root, log) }
}

describe("held-output buffer", () => {
  it("lists newest first across sessions", async () => {
    const { held } = await store()
    const now = Date.now()
    await held.hold({ at: now - 2_000, category: "passCompleted", text: "older", sessionID: "ses_a" })
    await held.hold({ at: now - 1_000, category: "taskCompleted", text: "newer", sessionID: "ses_b" })

    const items = await held.list(5)

    expect(items.map((item) => item.text)).toEqual(["newer", "older"])
    expect(items.map((item) => item.sessionID)).toEqual(["ses_b", "ses_a"])
  })

  it(`keeps the last ${HELD_LIMIT} per session`, async () => {
    const { held } = await store()
    const base = Date.now() - 60_000
    for (let index = 0; index < HELD_LIMIT + 5; index++) {
      await held.hold({ at: base + index, category: "passCompleted", text: `pass ${index}`, sessionID: "ses_a" })
    }

    const items = await held.list(100)

    expect(items).toHaveLength(HELD_LIMIT)
    expect(items[0]?.text).toBe(`pass ${HELD_LIMIT + 4}`)
    expect(items.at(-1)?.text).toBe("pass 5")
  })

  it("caps item text so one held answer cannot become a transcript", async () => {
    const { held } = await store()
    await held.hold({ category: "errors", text: "x".repeat(HELD_TEXT_LIMIT + 500) })

    const [item] = await held.list(1)

    expect(item?.text.length).toBe(HELD_TEXT_LIMIT)
  })

  it("survives a reload and drops entries older than the TTL", async () => {
    const { dir, held } = await store()
    await held.hold({ category: "errors", text: "recent", sessionID: "ses_a" })
    await held.hold({
      at: Date.now() - HELD_TTL_MS - 1,
      category: "passCompleted",
      text: "stale",
      sessionID: "ses_a",
    })
    await held.stop()

    const reopened = await createHeldStore(dir, log)
    const items = await reopened.list(10)

    expect(items.map((item) => item.text)).toEqual(["recent"])
    await reopened.stop()
  })

  it("retains a child output the orchestrator gate silences", async () => {
    const { held } = await store()
    const config = configSchema.parse(example)
    expect(config.notifications.orchestratorOnly).toBe(true)

    // the event-loop retention path: reduce past the orchestrator gate, then hold instead of send
    const envelope = reduce(
      { type: "session.step.ended", data: { sessionID: "ses_child", files: ["src/app.ts"] } },
      config,
      "silent child",
      undefined,
    )
    expect(envelope).not.toBeNull()
    await held.hold({
      category: envelope!.category,
      text: envelope!.text,
      ...(envelope!.sessionID === undefined ? {} : { sessionID: envelope!.sessionID }),
    })

    const [item] = await held.list(5)
    expect(item?.sessionID).toBe("ses_child")
    expect(item?.category).toBe("passCompleted")
    expect(item?.text).toContain("src/app.ts")
  })
})
