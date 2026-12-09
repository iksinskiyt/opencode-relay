import { createRequire } from "node:module"
import type { Logger } from "pino"
import type { Config } from "./config.js"
import type { Category } from "./envelope.js"

/** How often the OS idle clock is sampled; a poll + module cache, never a call per envelope. */
const POLL_MS = 30_000

const require = createRequire(import.meta.url)

interface IdleFfi {
  readonly getLastInputInfo: (buffer: Uint8Array) => number
  readonly getTickCount: () => number
}

let ffi: IdleFfi | null | undefined

/**
 * user32!GetLastInputInfo + kernel32!GetTickCount through raw bun:ffi: the OS idle clock with no
 * new dependency. Only the load is guarded; a failed load stays failed (null) for the process.
 */
function loadFfi(log: Logger): IdleFfi | null {
  if (ffi !== undefined) return ffi
  try {
    // createRequire keeps "bun:ffi" out of the module graph a node-based test runner sees
    const { dlopen, FFIType } = require("bun:ffi")
    const user32 = dlopen("user32.dll", {
      GetLastInputInfo: { args: [FFIType.ptr], returns: FFIType.i32 },
    })
    const kernel32 = dlopen("kernel32.dll", {
      GetTickCount: { args: [], returns: FFIType.u32 },
    })
    ffi = {
      getLastInputInfo: user32.symbols.GetLastInputInfo,
      getTickCount: kernel32.symbols.GetTickCount,
    }
  } catch (error) {
    log.debug({ error }, "presence: OS idle detection unavailable, treating the user as away")
    ffi = null
  }
  return ffi
}

/** Seconds since the last keyboard/mouse input, or undefined when this host cannot tell. */
function detectIdleSeconds(log: Logger): number | undefined {
  if (process.platform !== "win32") return undefined
  const lib = loadFfi(log)
  if (lib === null) return undefined
  const info = new Uint8Array(8)
  // LASTINPUTINFO { UINT cbSize; DWORD dwTime }
  new DataView(info.buffer).setUint32(0, 8, true)
  if (lib.getLastInputInfo(info) === 0) return undefined
  const last = new DataView(info.buffer).getUint32(4, true)
  // GetTickCount wraps at 49.7 days; unsigned subtraction keeps short idle spans correct
  return ((lib.getTickCount() - last) >>> 0) / 1000
}

interface IdleSample {
  readonly at: number
  readonly seconds: number | undefined
}

let sample: IdleSample | undefined

/** Cached OS idle seconds: at most one probe per POLL_MS, failures cached too. */
export function osIdleSeconds(log: Logger): number | undefined {
  const now = Date.now()
  if (sample !== undefined && now - sample.at < POLL_MS) return sample.seconds
  const seconds = detectIdleSeconds(log)
  sample = { at: now, seconds }
  return seconds
}

export interface PresenceOptions {
  /** Test seam: returns idle seconds, or undefined when unknown. */
  idleSeconds?: () => number | undefined
  /** Test seam: the clock for the TUI-activity window. */
  now?: () => number
}

export interface Presence {
  /** True = send; false = hold for `/relay missed`. Punch-through and disabled always send. */
  deliver(category: Category): boolean
  /** Records a TUI or chat interaction now. */
  touched(at?: number): void
  /** Starts the unref'd idle poll; returns its stop for the plugin cleanup. */
  start(): () => void
}

/**
 * At-desk suppression: hold a notification while the OS reports recent input or the operator just
 * used a relay command / answered a prompt. Detection failure always sends. Phone Link is not wired
 * (no reliable zero-dependency connection probe), so `presence.phoneLink` only reserves its shape.
 */
export function createPresence(config: Config, log: Logger, options: PresenceOptions = {}): Presence {
  const settings = config.presence
  const readIdle = options.idleSeconds ?? (() => osIdleSeconds(log))
  const now = options.now ?? Date.now
  let lastTouched: number | undefined

  return {
    deliver(category) {
      if (!settings.enabled) return true
      if (settings.punchThrough.includes(category)) return true
      const idle = readIdle()
      const activeAtDesk = idle !== undefined && idle < settings.idleSeconds
      const recentTui = lastTouched !== undefined && now() - lastTouched < settings.tuiSeconds * 1000
      return !(activeAtDesk || recentTui)
    },
    touched(at) {
      lastTouched = at ?? now()
    },
    start() {
      if (!settings.enabled || options.idleSeconds !== undefined) return () => {}
      const timer = setInterval(() => osIdleSeconds(log), POLL_MS)
      timer.unref?.()
      return () => clearInterval(timer)
    },
  }
}
