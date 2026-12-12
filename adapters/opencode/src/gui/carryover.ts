/**
 * Phonic Voice — call continuity.
 *
 * The window already keeps every call in its journal. This module turns the
 * newest one into the block a fresh call starts with, so the voice opens
 * already knowing the actual exchange instead of a one-line teaser.
 *
 * Everything here is pure string work on data already in memory: no storage,
 * no network, no timers. That keeps it usable from the server bundle too,
 * which formats the same calls into the Downloads transcript roll.
 */

import type { JournalCall } from "./journal"

/** The carry-over block is deliberately small: voice models degrade on huge prompts. */
export const CARRYOVER_MAX_CHARS = 1_500
const CARRYOVER_TURNS = 10
const TURN_CHARS = 220
/** Tools older than this are not part of "what we were doing at the end". */
const TOOL_WINDOW_MS = 5 * 60_000

export interface CarryoverOptions {
  sessionID: string
  /** The project folder this call is attached to, for the same-project fallback. */
  sessionDir?: string
  /** The session title, for the closing "you were working in" line. */
  sessionTitle?: string
  maxChars?: number
}

/** A folder name safe to use as a file name: the last path segment, lowercased. */
export function slugOf(directory: string): string {
  const parts = String(directory ?? "")
    .split(/[\\/]+/)
    .filter(Boolean)
  const name = parts.length > 0 ? parts[parts.length - 1] : ""
  const clean = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return clean || "voice-call"
}

function sameFolder(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false
  return a.replace(/[\\/]+$/, "").toLowerCase() === b.replace(/[\\/]+$/, "").toLowerCase()
}

/**
 * The call that carries over: this session's newest call, or — when the user
 * redials from a different session on the same project — the newest call whose
 * folder matches. `calls` is newest first.
 */
export function carryoverCall(
  calls: readonly JournalCall[],
  sessionID: string,
  sessionDir?: string,
): JournalCall | undefined {
  const mine = calls.find((call) => call.sessionID === sessionID)
  if (mine) return mine
  if (!sessionDir) return undefined
  return calls.find((call) => sameFolder(call.sessionDir, sessionDir))
}

function stamp(at: number): string {
  const date = new Date(at)
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`
}

function oneLine(text: string, limit: number): string {
  const clean = text.replace(/\s+/g, " ").trim()
  if (clean.length <= limit) return clean
  const slice = clean.slice(0, limit)
  const boundary = slice.lastIndexOf(" ")
  return (boundary > limit / 2 ? slice.slice(0, boundary) : slice).trim()
}

function endingPhrase(call: JournalCall): string {
  if (call.ending === "disconnected") return "our last call was cut off mid-call"
  if (call.ending === "failed") return "the call failed"
  return "you hung up normally"
}

function durationPhrase(call: JournalCall): string {
  const ended = call.endedAt ?? call.turns[call.turns.length - 1]?.at ?? call.startedAt
  const minutes = Math.round((ended - call.startedAt) / 60_000)
  if (minutes < 1) return "under a minute"
  if (minutes === 1) return "1 min"
  return `${minutes} min`
}

/** Tools from the last few minutes, deduplicated and in the order they were used. */
function endingTools(call: JournalCall): string[] {
  const ended = call.endedAt ?? call.turns[call.turns.length - 1]?.at ?? call.startedAt
  const recent = call.tools.filter((tool) => ended - tool.at <= TOOL_WINDOW_MS)
  const names: string[] = []
  for (const tool of recent) {
    if (tool.name && !names.includes(tool.name)) names.push(tool.name)
  }
  return names.slice(-6)
}

/**
 * The block appended to the call prompt. Empty when there is no earlier call
 * for this session or project, so a fresh install degrades gracefully.
 */
export function carryoverPrompt(
  calls: readonly JournalCall[],
  options: CarryoverOptions,
): string {
  const call = carryoverCall(calls, options.sessionID, options.sessionDir)
  if (!call) return ""

  const turns = call.turns.filter((turn) => turn.text.trim().length > 0)
  if (turns.length === 0) return ""

  const maxChars = Math.max(400, options.maxChars ?? CARRYOVER_MAX_CHARS)
  const header = `How the last call ended (${stamp(call.startedAt)}, ran ${durationPhrase(
    call,
  )}, ${endingPhrase(call)}):`

  // The developer's own words matter most, so the tail is kept verbatim and the
  // oldest turns are dropped first when the block runs long.
  const chosen = turns.slice(-CARRYOVER_TURNS).map((turn) => ({
    role: turn.role === "user" ? "Developer" : "You",
    text: oneLine(turn.text, TURN_CHARS),
  }))

  const tools = endingTools(call)
  const where = [
    `You were working in: session "${options.sessionTitle || "Untitled session"}"`,
    options.sessionDir ? `, folder ${options.sessionDir}` : "",
    ".",
  ].join("")

  const tail = [
    ...(tools.length > 0 ? [`Tools used near the end: ${tools.join(", ")}.`] : []),
    where,
    "Continue from this. Do not ask what you were doing; if something is unfinished, say where it stood and carry on.",
    "If our last call was cut off, say in one short line that you are picking up where it stopped.",
  ]

  const build = (entries: Array<{ role: string; text: string }>) =>
    [header, ...entries.map((entry) => `[${entry.role}] "${entry.text}"`), ...tail].join("\n")

  let block = build(chosen)
  while (block.length > maxChars && chosen.length > 1) {
    chosen.shift()
    block = build(chosen)
  }
  if (block.length > maxChars) block = block.slice(0, maxChars).trimEnd()
  return block
}

/**
 * The newest calls as a readable markdown roll, written to Downloads by the
 * server so a hard crash still leaves a current transcript on disk.
 */
export function transcriptRollMarkdown(
  calls: readonly JournalCall[],
  project: string,
  now = Date.now(),
): string {
  const newest = calls.slice(0, 10)
  if (newest.length === 0) return ""
  const lines: string[] = [
    `# Voice call transcript — ${project}`,
    "",
    `Updated ${new Date(now).toISOString()}. The newest ${newest.length} ${
      newest.length === 1 ? "call" : "calls"
    }, newest first.`,
    "",
  ]
  for (const call of newest) {
    lines.push(`## ${stamp(call.startedAt)} — ${endingPhrase(call)} (${durationPhrase(call)})`)
    for (const turn of call.turns) {
      const who = turn.role === "user" ? "Developer" : "Voice"
      lines.push(`**${who}:** ${oneLine(turn.text, 2_000)}`)
    }
    const tools: string[] = []
    for (const tool of call.tools) if (tool.name && !tools.includes(tool.name)) tools.push(tool.name)
    if (tools.length > 0) lines.push(`_Tools: ${tools.join(", ")}_`)
    lines.push("")
  }
  return lines.join("\n")
}

/**
 * The newest transcript lines matching `query`, chronological. With an empty
 * query this is simply the most recent lines overall.
 *
 * The journal is newest-call-first; iterating it oldest-first means the final
 * slice is the newest tail, which is what the tool promises.
 */
export function recallLines(
  calls: readonly JournalCall[],
  query: string,
  limit = 12,
): Array<{ when: string; who: string; text: string }> {
  const needle = typeof query === "string" ? query.trim().toLowerCase() : ""
  const matches: Array<{ when: string; who: string; text: string }> = []
  const oldestFirst = [...calls].sort((a, b) => a.startedAt - b.startedAt)
  for (const call of oldestFirst) {
    for (const turn of call.turns) {
      if (!needle || turn.text.toLowerCase().includes(needle)) {
        matches.push({
          when: new Date(turn.at).toISOString(),
          who: turn.role,
          text: turn.text,
        })
      }
    }
  }
  return matches.slice(-Math.max(1, limit))
}
