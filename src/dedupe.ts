import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Envelope } from "./envelope.js"
import { tmpPath } from "./paths.js"

export const DEDUPE_FILE = "dedupe.json"
const LIMIT = 1_000
/** A key older than this is forgotten, so a re-sent notice is not suppressed forever. */
export const DEDUPE_TTL_MS = 24 * 60 * 60 * 1_000
/** A send in flight holds its claim this long; a crashed host frees the key after it. */
export const CLAIM_TTL_MS = 120_000
/** Claims live apart from the committed set: an atomic create is the arbiter, not a file rewrite. */
const CLAIMS = "claims"

/** Bounded, persisted set of message IDs already handled, so a restart cannot answer twice. */
export interface DedupeStore {
  /** True the first time a key is seen, false for a repeat. */
  first(key: string): Promise<boolean>
  /** Whether the key was recorded, without recording it. */
  has(key: string): boolean
  /**
   * Claims `key` for this process and writes the claim to disk before returning true, so another
   * instance sharing this auth-state sees it and refuses. False when the key landed or is claimed.
   */
  claim(key: string): boolean
  /** Drops this process's claim, leaving a committed key in place. */
  release(key: string): void
  stop(): Promise<void>
}

interface Entry {
  /** The dedupe key. */
  readonly k: string
  /** When it was recorded, in ms. */
  readonly t: number
}

function parse(parsed: unknown, ttlMs: number, at: number): Entry[] {
  if (!Array.isArray(parsed)) return []
  return parsed.flatMap((entry): Entry[] => {
    // an older file held bare keys: their 24h start at the first read, not at some past write
    if (typeof entry === "string") return [{ k: entry, t: at }]
    const { k, t } = (entry ?? {}) as { k?: unknown; t?: unknown }
    if (typeof k !== "string" || typeof t !== "number") return []
    return at - t < ttlMs ? [{ k, t }] : []
  })
}

async function load(file: string, ttlMs: number, now: () => number): Promise<Entry[]> {
  try {
    return parse(JSON.parse(await readFile(file, "utf8")) as unknown, ttlMs, now())
  } catch {
    // missing or corrupt state is not worth a crash: dedupe is best-effort
    return []
  }
}

export async function createDedupeStore(
  dir = "auth-state",
  limit = LIMIT,
  options: { ttlMs?: number; claimTtlMs?: number; now?: () => number } = {},
): Promise<DedupeStore> {
  const ttlMs = options.ttlMs ?? DEDUPE_TTL_MS
  const claimTtlMs = options.claimTtlMs ?? CLAIM_TTL_MS
  const now = options.now ?? Date.now
  const file = join(dir, DEDUPE_FILE)
  const claims = join(dir, CLAIMS)
  const entries = await load(file, ttlMs, now)
  const times = new Map(entries.map(({ k, t }) => [k, t]))
  const order = entries.map(({ k }) => k)
  // evicted keys must not come back through the disk merge: the bound is the bound
  const dropped = new Set<string>()
  let queue: Promise<void> = Promise.resolve()

  /**
   * The file as another instance left it. The in-memory snapshot is from setup and misses every
   * commit a peer made since, which is exactly the window a duplicate send slips through.
   */
  const onDisk = (): Entry[] => {
    try {
      return parse(JSON.parse(readFileSync(file, "utf8")) as unknown, ttlMs, now())
    } catch {
      return []
    }
  }

  const onDiskLive = (key: string): boolean => onDisk().some((entry) => entry.k === key)

  const trim = (): void => {
    while (order.length > limit) {
      const oldest = order.shift()
      if (oldest !== undefined) {
        times.delete(oldest)
        dropped.add(oldest)
      }
    }
  }

  const remember = (key: string, at: number): void => {
    dropped.delete(key)
    times.set(key, at)
    order.push(key)
    trim()
  }

  const save = (): Promise<void> => {
    queue = queue.then(
      async () => {
        await mkdir(dir, { recursive: true })
        // merge what a peer committed since this instance loaded: a save must not drop its keys
        const known = new Set(order)
        for (const { k, t } of onDisk()) {
          if (dropped.has(k)) continue
          const mine = times.get(k)
          if (mine === undefined || t > mine) times.set(k, t)
          if (!known.has(k)) {
            known.add(k)
            order.push(k)
          }
        }
        trim()
        const fresh = order.flatMap((key) => {
          const t = times.get(key)
          return t === undefined ? [] : [{ k: key, t }]
        })
        const tmp = tmpPath(file)
        await writeFile(tmp, `${JSON.stringify(fresh)}\n`, "utf8")
        await rename(tmp, file)
      },
      async () => undefined,
    )
    return queue
  }

  const live = (key: string): boolean => {
    const at = times.get(key)
    return at !== undefined && now() - at < ttlMs
  }

  const claimPath = (key: string): string => join(claims, createHash("sha256").update(key).digest("hex"))

  const release = (key: string): void => {
    try {
      unlinkSync(claimPath(key))
    } catch {
      // not claimed, or a peer's stale claim already went: releasing is best-effort
    }
  }

  /** An exclusive create: one writer wins even when two instances claim the same key together. */
  const acquire = (path: string): boolean => {
    try {
      writeFileSync(path, String(now()), { flag: "wx" })
      return true
    } catch {
      // held by someone: take it over only once that claim is stale
    }
    try {
      if (now() - Number(readFileSync(path, "utf8")) < claimTtlMs) return false
      unlinkSync(path)
      writeFileSync(path, String(now()), { flag: "wx" })
      return true
    } catch {
      return false
    }
  }

  const claim = (key: string): boolean => {
    if (live(key) || onDiskLive(key)) return false
    try {
      mkdirSync(claims, { recursive: true })
    } catch {
      return false
    }
    const path = claimPath(key)
    if (!acquire(path)) return false
    // a commit may have landed between the check and our write: hand the claim back
    if (onDiskLive(key)) {
      release(key)
      return false
    }
    return true
  }

  return {
    async first(key) {
      if (live(key)) return false
      if (times.delete(key)) {
        const index = order.indexOf(key)
        if (index >= 0) order.splice(index, 1)
      }
      remember(key, now())
      await save()
      return true
    },
    has(key) {
      return live(key) || onDiskLive(key)
    },
    claim,
    release,
    async stop() {
      await queue
    },
  }
}

/**
 * Content identity of one envelope on one transport: category, session, the interaction it answers
 * and the text. Random envelope IDs cannot survive a restart, the content does.
 */
export function contentKey(transport: string, envelope: Envelope): string {
  const interaction = envelope.interaction?.formID ?? envelope.interaction?.permissionID ?? ""
  const digest = createHash("sha256").update(envelope.text).digest("hex")
  return `content:${transport}:${envelope.category}:${envelope.sessionID ?? ""}:${interaction}:${digest}`
}

/** Same content that already landed on a transport must not be sent again. */
export interface ContentGuard {
  /**
   * Claims the content for this transport: true when the caller may send, false when it already
   * landed or another send holds it. Synchronous on purpose: two flushes in one tick both reach the
   * check before either send lands, and only the first may proceed.
   */
  claim(transport: string, envelope: Envelope): boolean
  /** The send landed: records it, so a restart or a retry cannot repeat it. */
  commit(transport: string, envelope: Envelope): Promise<void>
  /** The send failed: drops the claim, so the retry may go again. */
  release(transport: string, envelope: Envelope): void
}

export function createContentGuard(store: DedupeStore): ContentGuard {
  // claimed but not yet delivered: in memory for the fast path, and on disk for other instances
  const pending = new Set<string>()
  return {
    claim(transport, envelope) {
      // an image is a deliberate send: two identical screenshots are not a repeated notice
      if (envelope.image !== undefined) return true
      const key = contentKey(transport, envelope)
      if (pending.has(key)) return false
      // persisted before the send: a second host sharing auth-state sees it and refuses
      if (!store.claim(key)) return false
      pending.add(key)
      return true
    },
    async commit(transport, envelope) {
      if (envelope.image !== undefined) return
      const key = contentKey(transport, envelope)
      try {
        await store.first(key)
      } catch {
        // bookkeeping only: a state write must never fail a send that already landed
      } finally {
        store.release(key)
        pending.delete(key)
      }
    },
    release(transport, envelope) {
      if (envelope.image !== undefined) return
      const key = contentKey(transport, envelope)
      pending.delete(key)
      store.release(key)
    },
  }
}
