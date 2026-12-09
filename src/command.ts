import type { CommandDefinition } from "@opencode/plugin/promise/command"
import type { ModelRef } from "./ai.js"
import type { TransportStatus } from "./envelope.js"
import type { HeldReader } from "./held.js"
import type { CorrelationStore } from "./interactions/correlation.js"
import { relayCommand, type GroupResult, type PairingDeps, type SessionInfo } from "./interactions/inbound.js"
import type { FormApi } from "./pairing.js"
import { COMMAND_DEADLINE_MS, withDeadline } from "./timeout.js"

export interface CommandDeps {
  /** config.json, for /relay notifications and status. */
  configPath: string
  /** Transport name, reported by /relay status. */
  provider: string
  /** Every configured transport, reported by /relay status. */
  transports?: readonly TransportStatus[]
  /** Session picked with /relay select, shared with inbound prompt replies. */
  selected: { sessionID?: string }
  /** Recent sessions from the plugin host (`ctx.session.list`). */
  sessions: () => Promise<SessionInfo[]>
  /** Models from the plugin host (`ctx.model.list`), for /relay model. */
  models?: () => Promise<ModelRef[]>
  /** Pending pass batches, from the batcher snapshot. */
  pending: () => { sessions: number; items: number }
  /** /relay pair: auth-state location and the live WhatsApp socket. */
  pairing?: PairingDeps
  /** /relay group: creates or reuses the transport group and persists it as the target. */
  group?: () => Promise<GroupResult>
  /** ctx.session.prompt: forwards a plain inbound message into a session. */
  prompt?: (input: { sessionID: string; text: string }) => Promise<void>
  /** Correlation store and the host's form API, for the interactive pair popup. */
  store?: CorrelationStore
  /** The plugin host's form API (`ctx.session.form`), for pair popups and form replies. */
  forms?: FormApi
  /** Discord HTTP client; defaults to the global fetch. */
  fetchImpl?: typeof fetch
  /** `/relay send`: posts one image to every live transport. */
  image?: (input: { path: string; caption?: string }) => Promise<string>
  /** `/relay inspect`: recent turns of any session (`ctx.session.context`). */
  inspect?: (input: { sessionID: string }) => Promise<string>
  /** Held outputs for `/relay missed`. */
  held?: HeldReader
  /** Marks the command as recent user activity, for presence suppression. */
  activity?: () => void
  /** Where the answer goes: the invoking session. */
  reply: (message: RelayReply) => Promise<void>
}

/** Static notice for the invoking session; the TUI renders `description` only. */
export interface RelayReply {
  sessionID: string
  text: string
  description: string
}

/** `/relay` as a chat command: the WhatsApp handlers, answered inside the invoking session. */
export function createCommand(deps: CommandDeps): CommandDefinition {
  return {
    name: "relay",
    description: "Relay status, sessions and notification settings",
    execute: async (input) => {
      let text: string
      try {
        text = await withDeadline(relayCommand(input.prompt.text, deps, String(input.sessionID)), "relay command", COMMAND_DEADLINE_MS)
      } catch (error) {
        text = `relay: ${(error as Error).message}`
      }
      await deps.reply({ sessionID: String(input.sessionID), text, description: text })
    },
  }
}
