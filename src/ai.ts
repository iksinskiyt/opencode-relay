import pino from "pino"
import { loadConfig, updateConfig, type Config } from "./config.js"
import type { Envelope } from "./envelope.js"

/** Same name as the plugin's logger: one relay, one log stream. */
const log = pino({ name: "opencode-relay" })

/** Matches `Model.Ref` from @opencode/schema, the shape `ctx.experimental.generate.text` takes. */
export interface ModelRef {
  readonly providerID: string
  readonly id: string
}

/** Configured AI model, or null when AI is off or that model is not available here. */
export function resolveModel(config: Config, availableModels: readonly ModelRef[]): ModelRef | null {
  if (!config.aiProcessing.enabled) return null
  const { providerID, modelID } = config.aiProcessing.model
  return availableModels.some((model) => model.providerID === providerID && model.id === modelID)
    ? { providerID, id: modelID }
    : null
}

/** What `/relay model` shows: the configured AI settings. */
export interface ModelSettings {
  readonly enabled: boolean
  readonly providerID: string
  readonly modelID: string
}

export async function modelSettings(path: string): Promise<ModelSettings> {
  const { aiProcessing } = await loadConfig(path)
  return { enabled: aiProcessing.enabled, ...aiProcessing.model }
}

/**
 * `/relay model <providerID> <modelID>`: resolve the typed ID against the host list (see
 * `matchModel`), write the resolved model to config.json and turn AI processing on. Throws with the
 * unknown/ambiguous answer when it does not resolve to exactly one model.
 */
export async function setModel(
  path: string,
  providerID: string,
  modelID: string,
  available: readonly ModelRef[] = [],
): Promise<ModelSettings> {
  // no host list (host reported none): the typed ID is written as it is
  const match: ModelMatch =
    available.length === 0
      ? { kind: "match", model: { providerID, id: modelID } }
      : matchModel(providerID, modelID, available)
  if (match.kind === "none") throw new Error(`unknown model: ${providerID}/${modelID} (see /relay model)`)
  if (match.kind === "ambiguous") {
    const refs = match.candidates.map((model) => `${model.providerID}/${model.id}`).join(", ")
    throw new Error(`ambiguous model: ${providerID}/${modelID} matches ${refs}; name one of them`)
  }
  const { providerID: provider, id } = match.model
  return updateConfig(path, (config) => {
    config.aiProcessing = { enabled: true, model: { providerID: provider, modelID: id } }
    return { enabled: true, providerID: provider, modelID: id }
  })
}

/** What a typed model ID resolved to, or why it did not resolve to one model. */
export type ModelMatch =
  | { readonly kind: "match"; readonly model: ModelRef }
  | { readonly kind: "none" }
  | { readonly kind: "ambiguous"; readonly candidates: readonly ModelRef[] }

/**
 * A variant suffix a user types on top of a real ID, such as `muse-spark-1.3-contributor` for
 * `muse-spark-1.3`. Only ever stripped from the typed ID, and only as a fallback: a real ID that
 * merely ends in a token (`deepseek-v4.1-flash`) still matches exactly on the first pass.
 */
const withoutVariant = (id: string): string => id.replace(/-[^-]+$/, "")

/**
 * Typed model ID -> the model the host reports. Exact ID first, then an ID that differs only by a
 * typed variant suffix, then a prefix/contains search; several candidates are reported, never guessed.
 */
export function matchModel(
  providerID: string,
  modelID: string,
  available: readonly ModelRef[],
): ModelMatch {
  const exact = available.find((model) => model.providerID === providerID && model.id === modelID)
  if (exact !== undefined) return { kind: "match", model: exact }

  const typed = modelID.toLowerCase()
  const bare = withoutVariant(typed)
  const byBare = available.find((model) => model.providerID === providerID && model.id.toLowerCase() === bare)
  if (byBare !== undefined) return { kind: "match", model: byBare }

  const near = available.filter((model) => {
    if (model.providerID !== providerID) return false
    const known = model.id.toLowerCase()
    return known.startsWith(typed) || typed.startsWith(known) || known.includes(typed)
  })
  const [only] = near
  if (only === undefined) return { kind: "none" }
  return near.length === 1 ? { kind: "match", model: only } : { kind: "ambiguous", candidates: near }
}

export interface Processor {
  summarize(envelope: Envelope): Promise<Envelope>
}

/** `ctx.experimental.generate.text`: one stateless prompt-and-model call, no session or tools. */
export type GenerateText = (input: {
  readonly prompt: string
  readonly model: ModelRef
}) => Promise<{ readonly text: string }>

/** The host's model list (`ctx.model.list`), asked for when it is needed. */
export type ListModels = () => Promise<readonly ModelRef[]>

const PROMPT = (text: string): string =>
  [
    "Summarise this OpenCode progress update for a chat notification in at most three short lines.",
    "Keep file paths, commands and error messages verbatim. Reply with the summary only.",
    "",
    text,
  ].join("\n")

/**
 * One summarising model call over plain text, through the host's stateless generate API.
 * A failed call returns the original text: a summary is never worth dropping a notification for.
 */
export async function summarizePass(
  text: string,
  model: ModelRef,
  generate?: GenerateText,
): Promise<string> {
  if (generate === undefined) return text
  try {
    const summary = (await generate({ prompt: PROMPT(text), model })).text.trim()
    return summary === "" ? text : summary
  } catch (error) {
    // delivery must never fail on a summary, but a silent provider error looks like "AI is broken"
    log.debug({ error, model }, "summary call failed, relaying the full text")
    return text
  }
}

/** Label for the short version; the full text follows it, never the other way round. */
const SUMMARY_HEADER = "summary:"

/** Wraps the configured model; without a generator (or model) the envelope passes through. */
export class ModelProcessor implements Processor {
  private config: Config
  /** The last good model list; the host's answer is kept until a better one arrives. */
  private available: readonly ModelRef[]
  private readonly listModels: ListModels
  private readonly generate: GenerateText | undefined
  private readonly configPath: string | undefined

  constructor(
    config: Config,
    listModels: ListModels = async () => [],
    generate?: GenerateText,
    configPath?: string,
  ) {
    this.config = config
    this.available = []
    this.listModels = listModels
    this.generate = generate
    this.configPath = configPath
  }

  async summarize(envelope: Envelope): Promise<Envelope> {
    // `/relay model` rewrites config.json: honour it without a host restart
    const model = await this.resolve(await this.current())
    if (model === null) return envelope
    const summary = await summarizePass(envelope.text, model, this.generate)
    // summary first, full text below: a short read on top, never a replacement that drops paragraphs
    return summary === envelope.text
      ? envelope
      : { ...envelope, text: `${SUMMARY_HEADER} ${summary}\n\n${envelope.text}` }
  }

  /**
   * The configured model against the host's list. The list is asked for on demand: the plugin loads
   * in the background, so a list frozen at setup can be empty while the host is still starting. A
   * miss re-queries the host and keeps the last good list, then resolves the configured ID the same
   * way `/relay model` did: exact first, then the typed variant/prefix (`matchModel`).
   */
  private async resolve(config: Config): Promise<ModelRef | null> {
    const known = resolveModel(config, this.available)
    if (known !== null) return known
    if (!config.aiProcessing.enabled) return null
    const models = await this.listModels().catch(() => this.available)
    if (models.length > 0) this.available = models
    const { providerID, modelID } = config.aiProcessing.model
    const match = matchModel(providerID, modelID, this.available)
    if (match.kind !== "match") {
      log.debug({ providerID, modelID, kind: match.kind }, "configured AI model does not resolve")
      return null
    }
    return match.model
  }

  /** The config on disk when there is a path; a read failure keeps the last good one. */
  private async current(): Promise<Config> {
    if (this.configPath === undefined) return this.config
    this.config = await loadConfig(this.configPath).catch(() => this.config)
    return this.config
  }
}

// Spec §18: only completion/error text is summarised. Forms and permission prompts go verbatim.
const SUMMARISED: readonly Envelope["category"][] = ["passCompleted", "taskCompleted", "errors"]

/** Envelope -> envelope to send. Questions and permissions never enter the processor. */
export function processEnvelope(processor: Processor, envelope: Envelope): Promise<Envelope> {
  return SUMMARISED.includes(envelope.category) ? processor.summarize(envelope) : Promise.resolve(envelope)
}
