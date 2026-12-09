import { readFile } from "node:fs/promises"
import pino from "pino"
import { describe, expect, it } from "vitest"
import { configSchema, type Config } from "../src/config.js"
import { createPresence } from "../src/presence.js"

const example = JSON.parse(await readFile(new URL("../examples/config.example.json", import.meta.url), "utf8"))
const log = pino({ level: "silent" })

const configWith = (presence: Partial<Config["presence"]>): Config => {
  const config = configSchema.parse(example)
  config.presence = { ...config.presence, ...presence }
  return config
}

describe("presence gate", () => {
  it("sends everything while presence is disabled", () => {
    const presence = createPresence(configWith({ enabled: false }), log, { idleSeconds: () => 0 })

    expect(presence.deliver("passCompleted")).toBe(true)
    expect(presence.deliver("taskCompleted")).toBe(true)
  })

  it("holds a routine notification while the OS reports recent input", () => {
    const presence = createPresence(configWith({ enabled: true, idleSeconds: 300 }), log, {
      idleSeconds: () => 10,
    })

    expect(presence.deliver("passCompleted")).toBe(false)
    expect(presence.deliver("taskCompleted")).toBe(false)
    expect(presence.deliver("sessionInterrupted")).toBe(false)
  })

  it("sends once the OS idle time reaches the threshold", () => {
    const presence = createPresence(configWith({ enabled: true, idleSeconds: 300 }), log, {
      idleSeconds: () => 300,
    })

    expect(presence.deliver("passCompleted")).toBe(true)
  })

  it("sends when idle detection is unavailable (fail open)", () => {
    const presence = createPresence(configWith({ enabled: true }), log, { idleSeconds: () => undefined })

    expect(presence.deliver("passCompleted")).toBe(true)
  })

  it("holds while a TUI or chat interaction is recent, then sends", () => {
    let now = 1_000_000
    const presence = createPresence(configWith({ enabled: true, idleSeconds: 300, tuiSeconds: 120 }), log, {
      idleSeconds: () => 10_000,
      now: () => now,
    })

    presence.touched()
    expect(presence.deliver("passCompleted")).toBe(false)

    now += 120_000
    expect(presence.deliver("passCompleted")).toBe(true)
  })

  it("lets punch-through categories send even while the user is at the desk", () => {
    const presence = createPresence(configWith({ enabled: true }), log, {
      idleSeconds: () => 0,
      now: () => 1_000_000,
    })
    presence.touched()

    expect(presence.deliver("questions")).toBe(true)
    expect(presence.deliver("permissions")).toBe(true)
    expect(presence.deliver("errors")).toBe(true)
    expect(presence.deliver("passCompleted")).toBe(false)
  })
})
