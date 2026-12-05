import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { existsSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"
import { dataRoot, pluginRoot, resolvePaths, withinRoots } from "../src/paths.js"

const BASE = join(tmpdir(), "relay-fake-root")
const url = (...parts: string[]): string => pathToFileURL(join(BASE, ...parts)).href

const tempDir = () => mkdtemp(join(tmpdir(), "relay-paths-"))

/** An isolation env: XDG_DATA_HOME points at a fresh directory, so no real install is touched. */
const dataEnv = async (): Promise<{ env: Record<string, string>; home: string }> => {
  const home = await tempDir()
  return { env: { XDG_DATA_HOME: home }, home: join(home, "opencode-relay") }
}

/** An install root with an optional config.json, and a session directory with an optional one. */
const dirs = async (options: { plugin: boolean; location: boolean }) => {
  const root = await tempDir()
  const location = await tempDir()
  if (options.plugin) await writeFile(join(root, "config.json"), '{"enabled":false}')
  if (options.location) await writeFile(join(location, "config.json"), '{"enabled":false}')
  return { root, location }
}

describe("pluginRoot", () => {
  it("takes the parent of dist/ and of src/", () => {
    expect(pluginRoot(url("dist", "index.js"))).toBe(BASE)
    expect(pluginRoot(url("src", "index.ts"))).toBe(BASE)
  })

  it("treats any other directory as the root itself", () => {
    expect(pluginRoot(url("index.js"))).toBe(BASE)
    expect(pluginRoot(url("build", "nested", "index.js"))).toBe(join(BASE, "build", "nested"))
  })
})

describe("dataRoot", () => {
  it("sits under XDG_DATA_HOME when set", () => {
    expect(dataRoot({ XDG_DATA_HOME: "/data" })).toBe(join("/data", "opencode-relay"))
  })

  it("falls back to ~/.local/share, never APPDATA", () => {
    expect(dataRoot({ APPDATA: "/roaming" }, "/home/me")).toBe(join("/home/me", ".local", "share", "opencode-relay"))
  })
})

describe("resolvePaths", () => {
  it("reads the data dir's config and keeps state beside it", async () => {
    const { env, home } = await dataEnv()
    const { root, location } = await dirs({ plugin: true, location: true })
    await mkdir(home, { recursive: true })
    await writeFile(join(home, "config.json"), '{"enabled":false}')

    expect(resolvePaths(location, root, env)).toEqual({
      configPath: join(home, "config.json"),
      dataDir: join(home, "auth-state"),
      source: "data",
      searched: [join(home, "config.json")],
    })
  })

  it("copies an in-repo config and its auth-state over once, keeping the old pair intact", async () => {
    const { env, home } = await dataEnv()
    const { root, location } = await dirs({ plugin: false, location: false })
    await writeFile(join(root, "config.json"), '{"enabled":false}')
    await mkdir(join(root, "auth-state", "whatsapp"), { recursive: true })
    await writeFile(join(root, "auth-state", "whatsapp", "creds.json"), '{"me":"x"}')

    const paths = resolvePaths(location, root, env)

    expect(paths).toMatchObject({ source: "legacy", migrated: join(root, "config.json") })
    expect(paths.configPath).toBe(join(home, "config.json"))
    expect(existsSync(join(home, "auth-state", "whatsapp", "creds.json"))).toBe(true)
    // the source is left alone: a half-finished migration must not lose the pairing
    expect(existsSync(join(root, "config.json"))).toBe(true)
  })

  it("copies legacy state over a data dir that already has a config, keeping its own files", async () => {
    const { env, home } = await dataEnv()
    const { root, location } = await dirs({ plugin: true, location: false })
    await mkdir(join(home, "auth-state"), { recursive: true })
    await writeFile(join(home, "config.json"), '{"enabled":false}')
    await writeFile(join(home, "auth-state", "interactions.json"), "[]")
    // a leftover install from before the migration: its config is stale, but selected.json never
    // reached the data dir, so the relay would forget the picked session
    await mkdir(join(root, "auth-state"), { recursive: true })
    await writeFile(join(root, "auth-state", "selected.json"), '{"sessionID":"ses_legacy"}')
    await writeFile(join(root, "auth-state", "interactions.json"), '[{"messageID":"stale"}]')

    expect(resolvePaths(location, root, env).source).toBe("data")
    expect(existsSync(join(home, "auth-state", "selected.json"))).toBe(true)
    // an existing file wins: the data dir's live records are not clobbered by the old copy
    expect(await readFile(join(home, "auth-state", "interactions.json"), "utf8")).toBe("[]")
  })

  it("migrates a config left in the session directory too", async () => {
    const { env, home } = await dataEnv()
    const { root, location } = await dirs({ plugin: false, location: true })

    const paths = resolvePaths(location, root, env)

    expect(paths).toMatchObject({ source: "legacy", migrated: join(location, "config.json") })
    expect(existsSync(join(home, "config.json"))).toBe(true)
  })

  it("reports both searched paths when neither exists", async () => {
    const { env, home } = await dataEnv()
    const { root, location } = await dirs({ plugin: false, location: false })

    const paths = resolvePaths(location, root, env)

    expect(paths).toMatchObject({ source: "missing", configPath: join(home, "config.json") })
    expect(paths.searched).toEqual([join(home, "config.json")])
  })

  it("does not treat the same directory twice as install root and session", async () => {
    const { env, home } = await dataEnv()
    const root = await tempDir()
    await writeFile(join(root, "config.json"), '{"enabled":false}')

    const paths = resolvePaths(root, root, env)

    expect(paths).toMatchObject({ source: "legacy", migrated: join(root, "config.json") })
    expect(existsSync(join(home, "config.json"))).toBe(true)
  })

  it("survives an install auth-state that is a junction onto the data dir", async () => {
    const { env, home } = await dataEnv()
    const { root, location } = await dirs({ plugin: true, location: false })
    await mkdir(join(home, "auth-state"), { recursive: true })
    await writeFile(join(home, "auth-state", "creds.json"), '{"me":"x"}')
    // the layout that killed setup: the link and the data dir are one directory, so cpSync threw
    symlinkSync(join(home, "auth-state"), join(root, "auth-state"), process.platform === "win32" ? "junction" : "dir")

    const paths = resolvePaths(location, root, env)

    expect(paths.source).toBe("legacy")
    expect(await readFile(join(home, "auth-state", "creds.json"), "utf8")).toBe('{"me":"x"}')
  })

  it("skips legacy state that is the data dir itself", async () => {
    const { env, home } = await dataEnv()
    const { root } = await dirs({ plugin: true, location: false })
    await mkdir(join(home, "auth-state"), { recursive: true })
    await writeFile(join(home, "auth-state", "selected.json"), '{"sessionID":"ses_1"}')
    await writeFile(join(home, "config.json"), '{"enabled":false}')

    // a session whose directory is the data directory
    const paths = resolvePaths(home, root, env)

    expect(paths.source).toBe("data")
    expect(await readFile(join(home, "auth-state", "selected.json"), "utf8")).toBe('{"sessionID":"ses_1"}')
  })

  it("skips legacy state that already sits inside the data dir", async () => {
    const { env, home } = await dataEnv()
    const { root } = await dirs({ plugin: true, location: false })
    await mkdir(home, { recursive: true })
    await writeFile(join(home, "config.json"), '{"enabled":false}')
    const location = join(home, "auth-state")
    await mkdir(join(location, "auth-state"), { recursive: true })
    await writeFile(join(location, "auth-state", "nested.json"), "{}")

    const paths = resolvePaths(location, root, env)

    expect(paths.source).toBe("data")
    // copying it up a level would plant a stale duplicate beside the live state
    expect(existsSync(join(home, "auth-state", "nested.json"))).toBe(false)
  })
})

describe("withinRoots", () => {
  it("accepts a file inside a root and refuses one outside it", async () => {
    const root = await tempDir()
    const outside = await tempDir()
    await writeFile(join(root, "shot.png"), "x")
    await writeFile(join(outside, "secret.png"), "x")

    expect(withinRoots(join(root, "shot.png"), [root])).not.toBeNull()
    expect(withinRoots(join(outside, "secret.png"), [root])).toBeNull()
  })

  it("refuses a `..` escape that resolves outside every root", async () => {
    const root = await tempDir()
    const parent = join(root, "..", `${"relay-paths-"}escape.png`)

    expect(withinRoots(parent, [root])).toBeNull()
  })

  it("accepts a missing file inside a root, so the loader can report it", async () => {
    const root = await tempDir()

    expect(withinRoots(join(root, "gone.png"), [root])).not.toBeNull()
  })
})
