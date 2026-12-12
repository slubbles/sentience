import type { Label, LogEntry, RenderMode } from "./log.js"
import { complete, type SavantOptions } from "./savant.js"

export interface CuratorDecision {
  id: string
  label: Label
  summary: string
  render: RenderMode
}

const LABELS: Label[] = ["important", "routine", "noise"]
const RENDER_MODES: RenderMode[] = ["full", "summary", "pointer"]

const ERROR_WORDS = /\b(error|failed|failure|exception|traceback|denied|timeout|refused)\b/i

function firstLine(text: string, max = 160): string {
  const line = text.replace(/\s+/g, " ").trim()
  return line.length > max ? `${line.slice(0, max - 3)}...` : line
}

/** The no-model fallback: same shape as Snap's answer, decided by simple rules. */
export function ruleDecision(entry: LogEntry): CuratorDecision {
  const id = entry.id
  const summary = firstLine(entry.text)
  if (entry.kind === "user" || entry.kind === "decision" || ERROR_WORDS.test(entry.text)) {
    return { id, label: "important", summary, render: "full" }
  }
  if (entry.text.length > 4_000) return { id, label: "routine", summary, render: "summary" }
  return { id, label: "routine", summary, render: "summary" }
}

/** Parse Snap's JSON answer; null when it is not usable, so the caller can fall back. */
export function parseDecision(id: string, raw: string): CuratorDecision | null {
  const match = raw.match(/\{[\s\S]*\}/)
  if (!match) return null
  try {
    const json = JSON.parse(match[0]) as Partial<CuratorDecision>
    if (!json.label || !LABELS.includes(json.label)) return null
    if (!json.render || !RENDER_MODES.includes(json.render)) return null
    return { id, label: json.label, summary: (json.summary ?? "").slice(0, 200), render: json.render }
  } catch {
    return null
  }
}

const SYSTEM = [
  "You label entries in a coding session log so a long-context model sees signal first.",
  "For the entry, answer with one JSON object and nothing else:",
  '{"label":"important|routine|noise","summary":"one line, max 140 chars","render":"full|summary|pointer"}',
  "important = the user's words, a decision, a bug, an error, a changed file.",
  "routine = ordinary output worth one line.",
  "noise = repeated dumps, boilerplate, failed retries with no new information.",
  "Never judge by length alone. Nothing is deleted; this only decides how it is shown.",
].join("\n")

export interface CurateOptions extends SavantOptions {
  model?: string
}

/** Ask Snap how to show one entry; falls back to rules when the model fails. */
export async function curate(entry: LogEntry, opts: CurateOptions = {}): Promise<CuratorDecision> {
  try {
    const reply = await complete(
      [
        { role: "system", content: SYSTEM },
        { role: "user", content: `[${entry.source}/${entry.kind}] ${entry.text.slice(0, 12_000)}` },
      ],
      { model: "subq-snap-1.3", maxTokens: 120, timeoutMs: 60_000, ...opts },
    )
    return parseDecision(entry.id, reply.text) ?? ruleDecision(entry)
  } catch {
    return ruleDecision(entry)
  }
}
