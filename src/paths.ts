import { copyFileSync, cpSync, existsSync, mkdirSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * The install root: `dist/index.js` and `src/index.ts` both sit one level below it, anything else
 * (a flattened single-file build) is its own root.
 */
export function pluginRoot(moduleUrl: string = import.meta.url): string {
  const dir = dirname(fileURLToPath(moduleUrl))
  const name = basename(dir)
  return name === "dist" || name === "src" ? dirname(dir) : dir
}

let tmpSeq = 0

/**
 * Unique sibling temp path. Two host instances write the same state file; a shared `file.tmp` lets
 * one rename the other's half-written file and throws ENOENT on the loser.
 */
export function tmpPath(file: string): string {
  return `${file}.${process.pid}.${tmpSeq++}.tmp`
}

/**
 * Where config and state live: a data directory outside the install, so a reinstall or `git pull`
 * cannot drop the WhatsApp pairing and the repo never holds secrets.
 */
export function dataRoot(env: Record<string, string | undefined> = process.env, home = homedir()): string {
  return join(env.XDG_DATA_HOME || join(home, ".local", "share"), "opencode-relay")
}

export interface RelayPaths {
  configPath: string
  /** Credentials, batches, outbox: inside the data dir, beside the config that won. */
  dataDir: string
  source: "data" | "legacy" | "missing"
  /** The old in-repo config.json this run copied to the data dir, when any. */
  migrated?: string
  /** Every config.json looked at, for the "relay disabled" log. */
  searched: string[]
}

/**
 * One-time migration off the install: copy, never delete, so a failed run leaves the old pair
 * intact and the caller can tell the user what to remove.
 */
function migrate(legacyConfig: string, configPath: string, dataDir: string): void {
  mkdirSync(dirname(configPath), { recursive: true })
  copyFileSync(legacyConfig, configPath)
  copyState(join(dirname(legacyConfig), "auth-state"), dataDir)
}

/** `..` and symlinks are resolved before the check, so neither can step outside a root. */
const real = (path: string): string => {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

const fold = (value: string): string => (process.platform === "win32" ? value.toLowerCase() : value)

/**
 * Copies the auth-state files the data dir does not have yet. An existing file always wins: state
 * left in the install is stale by definition once the data dir has its own selected session,
 * interaction records or pairing.
 *
 * A junction or symlink onto the data dir makes the copy a directory onto itself, which throws and
 * kills setup before it registers anything; state already inside the data dir is no migration either.
 */
function copyState(legacyState: string, dataDir: string): void {
  if (!existsSync(legacyState)) return
  const from = fold(real(legacyState))
  const to = fold(real(dataDir))
  if (from === to || from.startsWith(to + sep)) return
  mkdirSync(dataDir, { recursive: true })
  cpSync(legacyState, dataDir, { recursive: true, force: false, errorOnExist: false })
}

/**
 * Config and state live in the data directory, not with the session that loaded the plugin: the
 * host passes the session's directory, so anchoring there gives every other project a silent dead
 * plugin. A config.json still inside the install (or a project) is copied over once, so an older
 * install keeps working without re-pairing.
 */
export function resolvePaths(
  location: string,
  root: string = pluginRoot(),
  env: Record<string, string | undefined> = process.env,
): RelayPaths {
  const home = dataRoot(env)
  const configPath = join(home, "config.json")
  const dataDir = join(home, "auth-state")
  const dirs = [root, ...(location === root ? [] : [location])]
  if (existsSync(configPath)) {
    // a previous run moved the config; state files it left behind still belong in the data dir
    const legacyState = dirs.map((dir) => join(dir, "auth-state")).find((dir) => existsSync(dir))
    if (legacyState !== undefined) copyState(legacyState, dataDir)
    return { configPath, dataDir, source: "data", searched: [configPath] }
  }
  const candidates = dirs.map((dir) => join(dir, "config.json"))
  const legacy = candidates.find((candidate) => existsSync(candidate))
  if (legacy !== undefined) {
    migrate(legacy, configPath, dataDir)
    const searched = candidates.filter((candidate) => candidate !== legacy)
    return { configPath, dataDir, source: "legacy", migrated: legacy, searched: [configPath, ...searched] }
  }
  return { configPath, dataDir, source: "missing", searched: [configPath] }
}

/**
 * A path a user asked the relay to send: only files under one of these roots. Returns the resolved
 * path to send, or null when it is outside every root.
 */
export function withinRoots(path: string, roots: readonly string[]): string | null {
  const candidate = real(path)
  for (const root of roots) {
    const base = real(root)
    if (fold(candidate) === fold(base) || fold(candidate).startsWith(fold(base) + sep)) return candidate
  }
  return null
}
