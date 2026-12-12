/**
 * Phonic Voice — window-only call journal and device preference.
 *
 * Nothing here calls the server. Values live in localStorage, and every read
 * treats the stored JSON as untrusted: a malformed entry is dropped, never
 * thrown. Storage failures such as a full quota are swallowed.
 */

export type JournalTurn = {
  role: "user" | "assistant"
  text: string
  at: number
}

export type JournalTool = {
  name: string
  text: string
  at: number
}

export interface JournalCall {
  id: string
  sessionID: string
  /** The project folder this call worked in, so a redial from another session can find it. */
  sessionDir?: string
  startedAt: number
  endedAt?: number
  conversationId?: string
  /** Gemini's resumption handle, so a redial can rejoin the same call. */
  resumeHandle?: string
  /** Which voice engine ran this call. Missing on calls saved before 2026-12-09. */
  engine?: "phonic" | "gemini" | "grok"
  ending: "hung-up" | "failed" | "disconnected"
  turns: JournalTurn[]
  tools: JournalTool[]
}

const CALLS_KEY = "phonic-voice.journal.v1"
const DEVICE_KEY = "phonic-voice.input-device"
const MAX_CALLS = 60

const endings: readonly JournalCall["ending"][] = ["hung-up", "failed", "disconnected"]

function storage(): Storage | undefined {
  try {
    if (typeof localStorage === "undefined") return undefined
    return localStorage
  } catch {
    return undefined
  }
}

function readText(key: string): string {
  try {
    return storage()?.getItem(key) ?? ""
  } catch {
    return ""
  }
}

function writeText(key: string, value: string): void {
  try {
    storage()?.setItem(key, value)
  } catch {
    // A full quota or a locked-down window: keep going without persisting.
  }
}

function removeText(key: string): void {
  try {
    storage()?.removeItem(key)
  } catch {
    // Nothing to remove, or the storage is unavailable.
  }
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function readTime(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function readTurns(value: unknown): JournalTurn[] {
  if (!Array.isArray(value)) return []
  const turns: JournalTurn[] = []
  for (const item of value) {
    if (typeof item !== "object" || item === null) continue
    const entry = item as Record<string, unknown>
    if (entry.role !== "user" && entry.role !== "assistant") continue
    const text = readString(entry.text)
    const at = readTime(entry.at)
    if (text === undefined || at === undefined) continue
    turns.push({ role: entry.role, text, at })
  }
  return turns
}

function readTools(value: unknown): JournalTool[] {
  if (!Array.isArray(value)) return []
  const tools: JournalTool[] = []
  for (const item of value) {
    if (typeof item !== "object" || item === null) continue
    const entry = item as Record<string, unknown>
    const name = readString(entry.name)
    const text = readString(entry.text)
    const at = readTime(entry.at)
    if (name === undefined || text === undefined || at === undefined) continue
    tools.push({ name, text, at })
  }
  return tools
}

function readCall(value: unknown): JournalCall | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const entry = value as Record<string, unknown>
  const id = readString(entry.id)
  const sessionID = readString(entry.sessionID)
  const startedAt = readTime(entry.startedAt)
  if (!id || sessionID === undefined || startedAt === undefined) return undefined

  const ending = endings.includes(entry.ending as JournalCall["ending"])
    ? (entry.ending as JournalCall["ending"])
    : "disconnected"
  const call: JournalCall = {
    id,
    sessionID,
    startedAt,
    ending,
    turns: readTurns(entry.turns),
    tools: readTools(entry.tools),
  }
  const endedAt = readTime(entry.endedAt)
  if (endedAt !== undefined) call.endedAt = endedAt
  const sessionDir = readString(entry.sessionDir)
  if (sessionDir !== undefined) call.sessionDir = sessionDir
  const conversationId = readString(entry.conversationId)
  if (conversationId !== undefined) call.conversationId = conversationId
  const resumeHandle = readString(entry.resumeHandle)
  if (resumeHandle !== undefined) call.resumeHandle = resumeHandle
  if (entry.engine === "phonic" || entry.engine === "gemini" || entry.engine === "grok") call.engine = entry.engine
  return call
}

/** The stored calls, newest first, at most the last 20. Never throws. */
export function loadCalls(): JournalCall[] {
  return parseCalls(readText(CALLS_KEY))
}

function parseCalls(raw: string): JournalCall[] {
  if (!raw) return []

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []

  const calls: JournalCall[] = []
  const seen = new Set<string>()
  for (const item of parsed) {
    const call = readCall(item)
    if (!call || seen.has(call.id)) continue
    seen.add(call.id)
    calls.push(call)
  }
  calls.sort((a, b) => b.startedAt - a.startedAt)
  return calls.slice(0, MAX_CALLS)
}

/** Adds or replaces one call, keeping the newest 20. Never throws. */
export function saveCall(call: JournalCall): void {
  try {
    const next = [call, ...loadCalls().filter((existing) => existing.id !== call.id)]
    next.sort((a, b) => b.startedAt - a.startedAt)
    writeText(CALLS_KEY, JSON.stringify(next.slice(0, MAX_CALLS)))
  } catch {
    // Storage is unavailable, or the call could not be serialized.
  }
}

/**
 * A call in progress is saved again and again — on every transcript line and
 * every tool call. Parsing the whole history each time was measurable work on
 * the same thread that feeds the audio, so the parsed list is kept in memory and
 * only re-read when the stored text changes underneath us.
 */
let cache: { raw: string; calls: JournalCall[] } | undefined

/** The stored calls, newest first, reusing the last parse when nothing changed. */
export function loadCallsCached(): JournalCall[] {
  const raw = readText(CALLS_KEY)
  if (cache && cache.raw === raw) return cache.calls
  const calls = parseCalls(raw)
  cache = { raw, calls }
  return calls
}

/** The raw stored text, so the window can mirror it to the server. */
export function journalText(): string {
  return readText(CALLS_KEY)
}

/**
 * The newest calls as valid JSON, for the server mirror. The full journal
 * outgrows any storage cap eventually, and a cut-off JSON string cannot be
 * read back at all, so the mirror keeps only the newest calls.
 */
export function journalTextNewest(max: number): string {
  try {
    return JSON.stringify(loadCallsCached().slice(0, Math.max(1, max)))
  } catch {
    return ""
  }
}

/** Applies a change to the cached list and writes it once. */
export function saveCallCached(call: JournalCall): void {
  try {
    const existing = loadCallsCached()
    const next = [call, ...existing.filter((item) => item.id !== call.id)]
    next.sort((a, b) => b.startedAt - a.startedAt)
    const kept = next.slice(0, MAX_CALLS)
    const raw = JSON.stringify(kept)
    writeText(CALLS_KEY, raw)
    cache = { raw, calls: kept }
  } catch {
    // Storage is unavailable, or the call could not be serialized.
  }
}

/** The newest call overall, or the newest one for a session. */
export function latestCall(sessionID?: string): JournalCall | undefined {
  const calls = loadCalls()
  if (sessionID === undefined) return calls[0]
  return calls.find((call) => call.sessionID === sessionID)
}

/** Removes every stored call. Never throws. */
export function clearCalls(): void {
  removeText(CALLS_KEY)
  cache = undefined
}

/** The chosen microphone device id, or "" for the system default. */
export function getInputDeviceId(): string {
  const value = readText(DEVICE_KEY)
  return value.trim() ? value : ""
}

/** Saves the chosen microphone device id; "" means the system default. */
export function setInputDeviceId(id: string): void {
  const value = typeof id === "string" ? id : ""
  if (!value) {
    removeText(DEVICE_KEY)
    return
  }
  writeText(DEVICE_KEY, value)
}
