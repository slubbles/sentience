import { mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

export type Permission = "ask" | "always" | "off"

export interface Settings {
  browserControl: Permission
  desktopControl: Permission
}

const DEFAULTS: Settings = { browserControl: "ask", desktopControl: "ask" }

export function settingsDir(): string {
  // An empty env var (common from agent harnesses) means unset, not cwd.
  return process.env.SENTIENCE_HOME?.trim() || join(homedir(), ".sentience")
}

export function settingsPath(): string {
  return join(settingsDir(), "settings.json")
}

export async function loadSettings(): Promise<Settings> {
  try {
    const raw = await readFile(settingsPath(), "utf8")
    return { ...DEFAULTS, ...(JSON.parse(raw) as Partial<Settings>) }
  } catch {
    return { ...DEFAULTS }
  }
}

export async function setSetting<K extends keyof Settings>(key: K, value: Settings[K]): Promise<void> {
  const settings = await loadSettings()
  settings[key] = value
  await mkdir(settingsDir(), { recursive: true })
  await writeFile(settingsPath(), `${JSON.stringify(settings, null, 2)}\n`, "utf8")
}

/**
 * "always" lets hands act without asking; "ask" can't be honoured in a voice
 * turn, so it refuses with the one-line fix; "off" refuses outright.
 */
export async function requirePermission(kind: keyof Settings): Promise<void> {
  const settings = await loadSettings()
  const value = settings[kind]
  if (value === "always") return
  if (value === "off") throw new Error(`${kind} is off (${settingsPath()})`)
  throw new Error(`${kind} needs permission: set "${kind}": "always" in ${settingsPath()}`)
}
