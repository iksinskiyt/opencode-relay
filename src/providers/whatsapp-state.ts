import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

/** `<dataDir>/whatsapp/whatsapp-state.json`: the last connection outcome, since logs do not persist. */
const FILE = "whatsapp-state.json"

export interface WhatsAppStateRecord {
  readonly at: string
  /** Set once the socket opened; a later close replaces this record. */
  readonly open?: boolean
  /** Baileys close code: 401 logged out, 405 stale client version, 428 restart required. */
  readonly close?: number
  /** Why it closed or why it could not connect, as Baileys worded it. */
  readonly reason?: string
}

const statePath = (authDir: string): string => join(authDir, FILE)

/** Diagnosis only: a write failure costs `/relay status` a line, never the transport. */
export async function recordWhatsAppState(authDir: string, record: WhatsAppStateRecord): Promise<void> {
  try {
    await mkdir(authDir, { recursive: true })
    await writeFile(statePath(authDir), `${JSON.stringify(record)}\n`, "utf8")
  } catch {
    // the transport is already running; this file only makes its state readable later
  }
}

export async function whatsAppState(authDir: string): Promise<WhatsAppStateRecord | undefined> {
  try {
    return JSON.parse(await readFile(statePath(authDir), "utf8")) as WhatsAppStateRecord
  } catch {
    return undefined
  }
}

/** What a close code means for the operator: the code alone says nothing actionable. */
export function whatsappCloseHint(close: number): string | undefined {
  switch (close) {
    case 401:
      return "the phone unlinked this device: delete auth-state/whatsapp, then /relay pair whatsapp"
    case 405:
      return "WhatsApp rejected the handshake: pair again; if it repeats, the Baileys client version is stale"
    case 428:
    case 515:
      return "restart required: the socket reconnects on its own"
    case 440:
      return "another connection took this device over: two hosts share auth-state/whatsapp"
    default:
      return undefined
  }
}
