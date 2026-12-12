import type { LogEntry, RenderMode } from "./log.js"
import { estimateTokens } from "./tokens.js"

export interface RenderOptions {
  /** The last N entries are always shown in full, whatever their label. */
  verbatimRecent?: number
  /** Soft cap; older entries degrade to a summary or a pointer instead of being dropped. */
  budgetTokens?: number
}

export interface RenderedLog {
  text: string
  /** ids shown in full */
  included: string[]
  /** ids shown as a summary or pointer */
  pointers: string[]
  tokens: number
}

function firstLine(text: string, max = 200): string {
  const line = text.replace(/\s+/g, " ").trim()
  return line.length > max ? `${line.slice(0, max - 3)}...` : line
}

function baseMode(entry: LogEntry): RenderMode {
  if (entry.render) return entry.render
  if (entry.label === "noise") return "pointer"
  if (entry.label === "routine") return "summary"
  return "full"
}

/**
 * The log is never filtered or truncated away: entries that are not shown in
 * full are still present as a summary or as an id Savant can expand. That is
 * what keeps this lossless while staying inside the context budget.
 */
export function renderLog(entries: readonly LogEntry[], opts: RenderOptions = {}): RenderedLog {
  const verbatimRecent = opts.verbatimRecent ?? 20
  const budget = opts.budgetTokens ?? Number.POSITIVE_INFINITY
  const recentFrom = Math.max(0, entries.length - verbatimRecent)

  const blocks: string[] = []
  const included: string[] = []
  const pointers: string[] = []
  let tokens = 0

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]
    const head = `[${entry.id} ${entry.ts} ${entry.source}/${entry.kind}]`
    let mode: RenderMode = i >= recentFrom ? "full" : baseMode(entry)

    const render = (m: RenderMode): string => {
      if (m === "full") return `${head}\n${entry.text}`
      if (m === "summary") {
        return `${head} ${entry.summary ?? firstLine(entry.text)} (id ${entry.id} - call expand("${entry.id}") for the full text)`
      }
      return `${head} (id ${entry.id} - call expand("${entry.id}") to read)`
    }

    let block = render(mode)
    let cost = estimateTokens(block)

    // Over budget: older full entries degrade, newest ones keep full text.
    if (tokens + cost > budget && mode === "full" && i < recentFrom) {
      mode = entry.summary ? "summary" : "pointer"
      block = render(mode)
      cost = estimateTokens(block)
    }

    if (mode === "full") included.push(entry.id)
    else pointers.push(entry.id)

    blocks.push(block)
    tokens += cost
  }

  return { text: blocks.join("\n\n"), included, pointers, tokens }
}
