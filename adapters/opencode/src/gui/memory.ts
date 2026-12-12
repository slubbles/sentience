/**
 * Phonic Voice — remembered facts that survive calls and app restarts.
 *
 * Stored in localStorage next to the call journal. Every read treats the stored
 * JSON as untrusted and drops anything malformed; storage failures are
 * swallowed so a full quota can never break a call.
 */

import type { JournalCall } from "./journal"

export interface MemoryEntry {
  id: string
  text: string
  at: number
  /** The project folder this fact belongs to; absent means it applies everywhere. */
  scope?: string
}

const MEMORY_KEY = "phonic-voice.memory.v1"
const MAX_ENTRIES = 60
const MAX_TEXT = 400
/** How many facts are written into the call's system prompt. */
const PROMPT_LIMIT = 30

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

/** The saved facts, newest first. Never throws. */
export function loadMemory(): MemoryEntry[] {
  const raw = readText(MEMORY_KEY)
  if (!raw) return []

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []

  const entries: MemoryEntry[] = []
  const seen = new Set<string>()
  for (const item of parsed) {
    if (typeof item !== "object" || item === null) continue
    const record = item as Record<string, unknown>
    const id = typeof record.id === "string" ? record.id : ""
    const text = typeof record.text === "string" ? record.text.trim() : ""
    const at = typeof record.at === "number" && Number.isFinite(record.at) ? record.at : 0
    const scope = typeof record.scope === "string" && record.scope.trim() ? record.scope.trim() : undefined
    if (!id || !text || seen.has(id)) continue
    seen.add(id)
    entries.push({ id, text: text.slice(0, MAX_TEXT), at, ...(scope ? { scope } : {}) })
  }
  entries.sort((a, b) => b.at - a.at)
  return entries.slice(0, MAX_ENTRIES)
}

function save(entries: MemoryEntry[]): void {
  try {
    writeText(MEMORY_KEY, JSON.stringify(entries.slice(0, MAX_ENTRIES)))
  } catch {
    // Storage is unavailable; the in-memory call still works.
  }
}

/**
 * Saves one fact. An entry with the same text (ignoring case and spacing) is
 * refreshed instead of duplicated, and so is one that says nearly the same
 * thing — thirty-odd calls of "remember" had been piling up rewordings.
 * Returns the stored entry, or undefined when the text was empty.
 */
export function rememberFact(text: string, scope?: string): MemoryEntry | undefined {
  const clean = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : ""
  if (!clean) return undefined
  const value = clean.slice(0, MAX_TEXT)
  const where = typeof scope === "string" && scope.trim() ? scope.trim() : undefined
  const existing = loadMemory()
  const words = wordsOf(value)
  // Only compare with facts from the same place: the same sentence can be true
  // of one project and false of another.
  const near = existing.find((entry) => {
    if ((entry.scope ?? "") !== (where ?? "")) return false
    const other = wordsOf(entry.text)
    if (other.size === 0 || words.size === 0) return false
    let shared = 0
    for (const word of words) if (other.has(word)) shared += 1
    const overlap = shared / Math.max(words.size, other.size)
    if (overlap >= 0.7) return true
    // Also treat "the same fact, said longer" as the same, but only when the
    // shorter side carries enough words to be a real fact rather than a phrase.
    const shorter = Math.min(words.size, other.size)
    return shorter >= 3 && shared === shorter
  })
  const entry: MemoryEntry = {
    id: near?.id ?? `m-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    text: value,
    at: Date.now(),
    ...(where ? { scope: where } : {}),
  }
  save([entry, ...existing.filter((item) => item.id !== entry.id)])
  return entry
}

/** Meaningful words, so two phrasings of one fact compare as the same fact. */
function wordsOf(text: string): Set<string> {
  const stop = new Set(["the", "a", "an", "is", "are", "was", "were", "to", "of", "and", "in", "on", "for", "it", "that", "this"])
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((word) => word.length > 1 && !stop.has(word)),
  )
}

/** Drops every fact whose text contains `query`. Returns how many went. */
export function forgetFacts(query: string): number {
  const needle = typeof query === "string" ? query.trim().toLowerCase() : ""
  if (!needle) return 0
  const existing = loadMemory()
  const kept = existing.filter((entry) => !entry.text.toLowerCase().includes(needle))
  const removed = existing.length - kept.length
  if (removed > 0) save(kept)
  return removed
}

/** Removes every saved fact. */
export function clearMemory(): void {
  try {
    storage()?.removeItem(MEMORY_KEY)
  } catch {
    // Nothing to remove, or storage is unavailable.
  }
}

/** Adds facts that came from the server, keeping the newest copy of each. */
export function mergeMemory(facts: readonly string[]): void {
  const existing = loadMemory()
  // Key by text *and* scope: the same sentence can belong to two projects.
  const known = new Set(existing.map((entry) => `${entry.scope ?? ""}|${entry.text.toLowerCase()}`))
  const added: MemoryEntry[] = []
  for (const fact of facts) {
    let text = ""
    let scope: string | undefined
    if (typeof fact !== "string") continue
    // Scoped facts travel as JSON so one string list can carry both kinds.
    if (fact.startsWith("{")) {
      try {
        const parsed = JSON.parse(fact) as { text?: unknown; scope?: unknown }
        text = typeof parsed.text === "string" ? parsed.text : ""
        scope = typeof parsed.scope === "string" && parsed.scope.trim() ? parsed.scope.trim() : undefined
      } catch {
        continue
      }
    } else {
      text = fact
    }
    const clean = text.replace(/\s+/g, " ").trim()
    if (!clean) continue
    const key = `${scope ?? ""}|${clean.toLowerCase()}`
    if (known.has(key)) continue
    known.add(key)
    added.push({
      id: `m-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      text: clean.slice(0, MAX_TEXT),
      at: Date.now(),
      ...(scope ? { scope } : {}),
    })
  }
  if (added.length > 0) save([...added, ...existing])
}

/** Every saved fact as text, scoped ones encoded, for the server-side copy. */
export function memoryTexts(): string[] {
  return loadMemory().map((entry) =>
    entry.scope ? JSON.stringify({ text: entry.text, scope: entry.scope }) : entry.text,
  )
}

/** The folder a fact belongs to, from a session directory. */
export function scopeOf(directory: string): string | undefined {
  const parts = String(directory ?? "").split(/[\\/]+/).filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1].toLowerCase() : undefined
}

/** Facts that apply here: the global ones plus this project's. */
export function factsFor(scope?: string): MemoryEntry[] {
  const wanted = scope ? scope.toLowerCase() : undefined
  return loadMemory().filter((entry) => !entry.scope || (wanted !== undefined && entry.scope === wanted))
}

/** The block appended to the call's system prompt. Empty when nothing is saved. */
export function memoryPrompt(limit = PROMPT_LIMIT, scope?: string): string {
  const entries = factsFor(scope).slice(0, Math.max(1, limit))
  if (entries.length === 0) return ""
  const lines = entries.map((entry) =>
    entry.scope ? `- ${entry.text} (about this project)` : `- ${entry.text}`,
  )
  return [
    "Facts you saved on earlier calls with this developer:",
    ...lines,
    "Use them when they are relevant. Never read this list aloud, and never mention that you have a memory list.",
  ].join("\n")
}

/**
 * What was talked about in the last few calls on this session, so a new call
 * starts already knowing where the work stood instead of asking again.
 * Empty when this session has no call history.
 *
 * When the developer redials from a different session on the same project, the
 * newest call for that folder is used instead of losing the history.
 */
export function recentWorkPrompt(
  calls: readonly JournalCall[],
  sessionID: string,
  limit = 3,
  sessionDir?: string,
): string {
  let mine = calls.filter((call) => call.sessionID === sessionID)
  if (mine.length === 0 && sessionDir) {
    const wanted = sessionDir.replace(/[\\/]+$/, "").toLowerCase()
    mine = calls.filter(
      (call) =>
        call.sessionDir !== undefined &&
        call.sessionDir.replace(/[\\/]+$/, "").toLowerCase() === wanted,
    )
  }
  mine = mine.slice(0, Math.max(1, limit))
  if (mine.length === 0) return ""

  const lines: string[] = []
  for (const call of mine) {
    const stamp = new Date(call.startedAt)
    const when = `${stamp.getFullYear()}-${String(stamp.getMonth() + 1).padStart(2, "0")}-${String(
      stamp.getDate(),
    ).padStart(2, "0")}`
    // The developer's own words are the best summary of what a call was about.
    const opening = call.turns.find((turn) => turn.role === "user" && turn.text.trim().length > 0)
    const closing = [...call.turns].reverse().find((turn) => turn.role === "assistant" && turn.text.trim().length > 0)
    const parts: string[] = []
    if (opening) parts.push(`they opened with "${opening.text.trim().slice(0, 160)}"`)
    if (closing) parts.push(`you last said "${closing.text.trim().slice(0, 160)}"`)
    lines.push(`- ${when}: ${parts.join(", ") || "a short call with nothing recorded"}`)
  }

  return [
    "Your own voice calls on this session, newest first:",
    ...lines,
    "This is your history, not a list to read out. Continue from it naturally, and never say you are reading a log.",
  ].join("\n")
}
