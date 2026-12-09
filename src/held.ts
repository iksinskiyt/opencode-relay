import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Logger } from "pino"
import { CATEGORIES, type Category } from "./envelope.js"
import { tmpPath } from "./paths.js"

export const HELD_FILE = "held.json"
/** Newest N per session; beyond that the oldest of that session drops. */
export const HELD_LIMIT = 20
/** Per-item text cap: enough to recognise a held answer without turning the file into a transcript. */
export const HELD_TEXT_LIMIT = 2_000
/** Pull-only buffer; after a week an item is stale, not missed. */
export const HELD_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** One suppressed notification, as `/relay missed` prints it. */
export interface HeldOutput {
  readonly at: number
  readonly category: Category
  readonly text: string
  readonly sessionID?: string
}

/** The reader `relayCommand` needs; the writer stays inside the plugin setup. */
export interface HeldReader {
  /** Newest first, expired entries dropped, at most `limit`. */
  list(limit: number): Promise<HeldOutput[]>
}

export interface HeldStore extends HeldReader {
  /** Retains a suppressed notification. Never throws into the event loop. */
  hold(item: Omit<HeldOutput, "at"> & { at?: number }): Promise<void>
  /** Waits for the last write before the plugin unloads. */
  stop(): Promise<void>
}

/** Per-session buckets keyed by sessionID ("" for events without one). */
type HeldState = Record<string, HeldOutput[]>

export async function createHeldStore(dir: string, log: Logger): Promise<HeldStore> {
  const file = join(dir, HELD_FILE)
  const state = await load(dir, log)
  let queue: Promise<void> = Promise.resolve()

  const persist = (): Promise<void> => {
    const body = state
    queue = queue
      .then(
        async () => {
          await mkdir(dir, { recursive: true })
          const tmp = tmpPath(file)
          await writeFile(tmp, `${JSON.stringify(body, null, 2)}\n`, "utf8")
          await rename(tmp, file)
        },
        async () => undefined,
      )
      .catch((error: unknown) => log.warn({ error }, "held.json write failed"))
    return queue
  }

  return {
    async hold(item) {
      const key = item.sessionID ?? ""
      const list = [...(state[key] ?? [])]
      const text = item.text.length > HELD_TEXT_LIMIT ? item.text.slice(0, HELD_TEXT_LIMIT) : item.text
      list.push({
        at: item.at ?? Date.now(),
        category: item.category,
        text,
        ...(key === "" ? {} : { sessionID: key }),
      })
      state[key] = list.slice(-HELD_LIMIT)
      await persist()
    },
    async list(limit) {
      const cutoff = Date.now() - HELD_TTL_MS
      return Object.values(state)
        .flat()
        .filter((item) => item.at > cutoff)
        .sort((a, b) => b.at - a.at)
        .slice(0, Math.max(0, limit))
    },
    stop: () => queue,
  }
}

async function load(dir: string, log: Logger): Promise<HeldState> {
  try {
    return sanitize(JSON.parse(await readFile(join(dir, HELD_FILE), "utf8")))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn({ error }, "held.json unreadable, starting with no held outputs")
    }
    return {}
  }
}

/** A corrupt or hand-edited file must never inject junk into `/relay missed`. */
function sanitize(raw: unknown): HeldState {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {}
  const state: HeldState = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!Array.isArray(value)) continue
    const items = value.filter(isHeld)
    if (items.length > 0) state[key] = items.slice(-HELD_LIMIT)
  }
  return state
}

function isHeld(value: unknown): value is HeldOutput {
  if (typeof value !== "object" || value === null) return false
  const { at, category, text, sessionID } = value as Record<string, unknown>
  return (
    typeof at === "number" &&
    typeof text === "string" &&
    CATEGORIES.includes(category as Category) &&
    (sessionID === undefined || typeof sessionID === "string")
  )
}
