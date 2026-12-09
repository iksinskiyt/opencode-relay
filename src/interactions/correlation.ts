import { readFileSync } from "node:fs"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpPath } from "../paths.js"

export type InteractionType = "form" | "permission" | "pairing"

/**
 * One delivered notification: (transport, messageID) -> the session that produced it, so a reply
 * quoting that message lands in the right session.
 */
export interface NotificationRecord {
  readonly provider: string
  readonly messageID: string
  readonly sessionID: string
  readonly createdAt: number
  readonly expiresAt: number
}

/** One answer value, the shape `session.form.reply` accepts. */
export type PartialAnswer = string | number | boolean | string[]

/** One outbound prompt we are waiting on a reply for. */
export interface PendingInteraction {
  provider: string
  externalUserID: string
  chatID: string
  /** id of the message we sent, the dedupe key and the quoted-reply anchor. */
  messageID: string
  sessionID: string
  formID?: string
  permissionID?: string
  type: InteractionType
  /** Popup stage on a `pairing` record; unset for transport prompts. */
  pair?: "provider" | "number" | "discord-target" | "discord-channel" | "discord-dm"
  createdAt: number
  expiresAt: number
  status: "pending" | "resolved" | "expired"
  /** Form fields answered so far: a button fills one at a time, the form stays pending between. */
  partial?: Readonly<Record<string, PartialAnswer>>
  /** False when the host offered no `always` for this permission (a scope-wide grant): absent means offered. */
  canAlways?: boolean
}

export interface PendingInput {
  provider: string
  externalUserID: string
  chatID: string
  messageID: string
  sessionID: string
  formID?: string
  permissionID?: string
  type: InteractionType
  pair?: "provider" | "number" | "discord-target" | "discord-channel" | "discord-dm"
  canAlways?: boolean
}

export interface CorrelationStore {
  /** Idempotent on messageID: a redelivered send does not create a second entry. */
  add(input: PendingInput, ttlMs?: number): Promise<PendingInteraction>
  get(messageID: string): PendingInteraction | undefined
  /**
   * Newest live prompt for that identity, for transports that cannot quote the message. Falls back
   * to any user in the same chat, because a transport may report a different sender on replies.
   */
  resolve(provider: string, externalUserID: string, chatID: string): PendingInteraction | undefined
  complete(messageID: string): Promise<PendingInteraction | undefined>
  /** Saves the fields answered so far, so the next click continues the same form. */
  partial(messageID: string, answer: Readonly<Record<string, PartialAnswer>>): Promise<PendingInteraction | undefined>
  /**
   * Newest prompt for that identity that timed out a moment ago, so an answer that missed it gets
   * "expired" instead of being forwarded as a fresh prompt.
   */
  lastExpired(provider: string, externalUserID: string, chatID: string): PendingInteraction | undefined
  /** Marks timed-out entries expired and drops old settled ones. Returns how many just expired. */
  expire(now?: number): Promise<number>
  /**
   * Settles the record of a form answered or cancelled elsewhere (the TUI, another chat), so an
   * answer from chat cannot land on a dead form. Returns how many records it settled.
   */
  settleForm(formID: string): Promise<number>
  /**
   * Same for a permission answered elsewhere (the TUI, the Discord buttons): a permission is asked
   * once and every transport it was mirrored to dies with it.
   */
  settlePermission(permissionID: string): Promise<number>
  list(): PendingInteraction[]
  /**
   * Remembers which session a delivered notification came from, keyed by the transport message ID,
   * so a reply quoting it is forwarded there (and retargets the selection).
   */
  recordNotification(provider: string, messageID: string, sessionID: string, ttlMs?: number): Promise<void>
  getNotification(messageID: string): NotificationRecord | undefined
}

export const DEFAULT_TTL_MS = 15 * 60 * 1000
/** Quoted notifications may be answered much later than prompts: a day, capped, is enough. */
const NOTIFICATION_TTL_MS = 24 * 60 * 60 * 1000
const NOTIFICATION_CAP = 200
const NOTIFICATION_FILE = "notifications.json"
const RETENTION_MS = 60 * 60 * 1000
/**
 * How long after expiry a missed answer is still called "expired". Longer would swallow ordinary
 * prompts for the rest of the retention window.
 */
const EXPIRED_NOTICE_MS = 10 * 60 * 1000
const FILE = "interactions.json"

const load = async (file: string): Promise<Map<string, PendingInteraction>> => {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as PendingInteraction[]
    return new Map(parsed.map((record) => [record.messageID, record]))
  } catch {
    // missing or corrupt state is not worth a crash: correlation is best-effort
    return new Map()
  }
}

const loadNotifications = async (file: string): Promise<Map<string, NotificationRecord>> => {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as NotificationRecord[]
    return new Map(parsed.map((record) => [record.messageID, record]))
  } catch {
    return new Map()
  }
}

export async function createCorrelationStore(
  dir = "auth-state",
  now: () => number = Date.now,
): Promise<CorrelationStore> {
  const file = join(dir, FILE)
  const records = await load(file)
  const notificationFile = join(dir, NOTIFICATION_FILE)
  const notifications = await loadNotifications(notificationFile)
  let queue: Promise<void> = Promise.resolve()
  let notificationQueue: Promise<void> = Promise.resolve()

  /**
   * Prompts recorded by another host sharing this auth-state: the in-memory snapshot is from setup,
   * so a permission or form asked on a peer is otherwise invisible here and its answer gets forwarded
   * as a fresh prompt. Merged on each lookup; terminal state and partial form answers win only when
   * they do not clash with what this host holds.
   */
  const onDisk = (): PendingInteraction[] => {
    try {
      return JSON.parse(readFileSync(file, "utf8")) as PendingInteraction[]
    } catch {
      return []
    }
  }
  const refresh = (): void => {
    for (const peer of onDisk()) {
      const local = records.get(peer.messageID)
      if (local === undefined) {
        records.set(peer.messageID, peer)
        continue
      }
      if (local.status === "pending" && peer.status !== "pending") local.status = peer.status
      if (peer.partial !== undefined) local.partial = { ...peer.partial, ...(local.partial ?? {}) }
    }
  }

  /**
   * Notifications recorded by another host sharing this auth-state: the host that polls must not
   * call a quoted reply unresolved just because the host that delivered the message wrote the record.
   */
  const refreshNotifications = (): void => {
    try {
      const peers = JSON.parse(readFileSync(notificationFile, "utf8")) as NotificationRecord[]
      for (const peer of peers) if (!notifications.has(peer.messageID)) notifications.set(peer.messageID, peer)
    } catch {
      // missing or corrupt peer state: this host's own snapshot still answers
    }
  }

  /** Same serialised tmp+rename pattern as prompts, in its own file so old state loads unchanged. */
  const saveNotifications = (): Promise<void> => {
    notificationQueue = notificationQueue.then(
      async () => {
        await mkdir(dir, { recursive: true })
        const tmp = tmpPath(notificationFile)
        await writeFile(tmp, `${JSON.stringify([...notifications.values()], null, 2)}\n`, "utf8")
        await rename(tmp, notificationFile)
      },
      async () => undefined,
    )
    return notificationQueue
  }

  // serialise writes so two concurrent mutations cannot fight over the temp file
  const save = (): Promise<void> => {
    queue = queue.then(
      async () => {
        await mkdir(dir, { recursive: true })
        const tmp = tmpPath(file)
        await writeFile(tmp, `${JSON.stringify([...records.values()], null, 2)}\n`, "utf8")
        await rename(tmp, file)
      },
      async () => undefined,
    )
    return queue
  }

  /** Newest record matching the predicate, preferring an exact sender over the same chat. */
  const find = (
    provider: string,
    externalUserID: string,
    chatID: string,
    matches: (record: PendingInteraction, at: number) => boolean,
  ): PendingInteraction | undefined => {
    const at = now()
    let exact: PendingInteraction | undefined
    let sameChat: PendingInteraction | undefined
    for (const record of records.values()) {
      if (record.provider !== provider || record.chatID !== chatID || !matches(record, at)) continue
      if (record.externalUserID === externalUserID) {
        if (exact === undefined || record.createdAt >= exact.createdAt) exact = record
      } else if (sameChat === undefined || record.createdAt >= sameChat.createdAt) {
        sameChat = record
      }
    }
    return exact ?? sameChat
  }

  /** Resolves every pending record of one interaction, so no transport keeps it pending. */
  const settle = async (matches: (record: PendingInteraction) => boolean): Promise<number> => {
    let settled = 0
    for (const record of records.values()) {
      if (!matches(record) || record.status !== "pending") continue
      record.status = "resolved"
      settled++
    }
    if (settled > 0) await save()
    return settled
  }

  return {
    async add(input, ttlMs = DEFAULT_TTL_MS) {
      const existing = records.get(input.messageID)
      if (existing !== undefined) return existing
      const createdAt = now()
      const record: PendingInteraction = {
        provider: input.provider,
        externalUserID: input.externalUserID,
        chatID: input.chatID,
        messageID: input.messageID,
        sessionID: input.sessionID,
        type: input.type,
        createdAt,
        expiresAt: createdAt + ttlMs,
        status: "pending",
      }
      if (input.formID !== undefined) record.formID = input.formID
      if (input.permissionID !== undefined) record.permissionID = input.permissionID
      if (input.pair !== undefined) record.pair = input.pair
      if (input.canAlways !== undefined) record.canAlways = input.canAlways
      records.set(record.messageID, record)
      await save()
      return record
    },

    get(messageID) {
      refresh()
      return records.get(messageID)
    },

    resolve(provider, externalUserID, chatID) {
      refresh()
      return find(
        provider,
        externalUserID,
        chatID,
        (record, at) => record.status === "pending" && record.expiresAt > at,
      )
    },

    lastExpired(provider, externalUserID, chatID) {
      refresh()
      // a prompt past its expiry counts before the tick marks it, so a race never forwards an answer
      return find(
        provider,
        externalUserID,
        chatID,
        (record, at) =>
          (record.status === "expired" || (record.status === "pending" && record.expiresAt <= at)) &&
          record.expiresAt >= at - EXPIRED_NOTICE_MS,
      )
    },

    async complete(messageID) {
      const record = records.get(messageID)
      if (record === undefined) return undefined
      if (record.status === "pending") record.status = "resolved"
      await save()
      return record
    },

    async partial(messageID, answer) {
      const record = records.get(messageID)
      if (record === undefined) return undefined
      record.partial = answer
      await save()
      return record
    },

    async expire(at = now()) {
      let expired = 0
      let changed = false
      for (const [id, record] of records) {
        if (record.status === "pending" && record.expiresAt <= at) {
          record.status = "expired"
          expired++
          changed = true
        } else if (record.status !== "pending" && record.expiresAt < at - RETENTION_MS) {
          records.delete(id)
          changed = true
        }
      }
      if (changed) await save()
      return expired
    },

    async settleForm(formID) {
      // pairs are settled by the pair handler; this catches transport prompts answered elsewhere
      return await settle((record) => record.formID === formID)
    },

    async settlePermission(permissionID) {
      return await settle((record) => record.permissionID === permissionID)
    },

    list() {
      refresh()
      return [...records.values()]
    },

    async recordNotification(provider, messageID, sessionID, ttlMs = NOTIFICATION_TTL_MS) {
      const at = now()
      const existing = notifications.get(messageID)
      if (existing !== undefined && existing.expiresAt > at) return
      notifications.set(messageID, {
        provider,
        messageID,
        sessionID,
        createdAt: at,
        expiresAt: at + ttlMs,
      })
      // bounded state: a busy day of passes must not grow the file forever
      while (notifications.size > NOTIFICATION_CAP) {
        let oldest: NotificationRecord | undefined
        for (const record of notifications.values()) {
          if (oldest === undefined || record.createdAt < oldest.createdAt) oldest = record
        }
        if (oldest === undefined) break
        notifications.delete(oldest.messageID)
      }
      await saveNotifications()
    },

    getNotification(messageID) {
      refreshNotifications()
      const record = notifications.get(messageID)
      if (record === undefined) return undefined
      return record.expiresAt > now() ? record : undefined
    },
  }
}
