import type { Label, LogEntry, RenderMode } from "./log.js"
import type { SavantOptions } from "./savant.js"

export type DecisionSource = "snap" | "rules"

export interface CuratorDecision {
  id: string
  label: Label
  summary: string
  render: RenderMode
  source: DecisionSource
  /** Snap confidence for the label choice, when the API reported one. */
  labelConfidence?: number
  /** Snap confidence for the render choice, when the API reported one. */
  renderConfidence?: number
  /** Alias for labelConfidence, for callers that only track one value. */
  confidence?: number
  /** Set when a Snap attempt failed and this decision fell back to rules. */
  error?: string
}

export interface CurateResult {
  decisions: CuratorDecision[]
  curated: number
  viaSnap: number
  viaRules: number
  /** Error messages from entries whose Snap call failed and fell back to rules. */
  errors: string[]
  errorCount: number
  lastError: string | null
}

export const SNAP_MODEL = "subq-snap-1.3"

const LABELS: Label[] = ["important", "routine", "noise"]
const RENDER_MODES: RenderMode[] = ["full", "summary", "pointer"]

export const LABEL_OPTIONS: Label[] = LABELS
export const RENDER_OPTIONS: RenderMode[] = RENDER_MODES

const ERROR_WORDS = /\b(error|failed|failure|exception|traceback|denied|timeout|refused)\b/i

function firstLine(text: string, max = 160): string {
  const line = text.replace(/\s+/g, " ").trim()
  return line.length > max ? `${line.slice(0, max - 3)}...` : line
}

/** The no-model fallback: same shape as Snap's answer, decided by simple rules. */
export function ruleDecision(entry: LogEntry, error?: string): CuratorDecision {
  const id = entry.id
  const summary = firstLine(entry.text)
  const base = { id, summary, source: "rules" as const, ...(error ? { error } : {}) }
  if (entry.kind === "user" || entry.kind === "decision" || ERROR_WORDS.test(entry.text)) {
    return { ...base, label: "important", render: "full" }
  }
  return { ...base, label: "routine", render: "summary" }
}

function asConfidence(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

/**
 * Parse a Decisions API response object ({answers: {label: ..., render: ...}}).
 * Returns null when either choice is missing or outside the allowed set, so
 * the caller counts it as a Snap failure instead of a Snap success.
 */
export function parseSnapResponse(id: string, entryText: string, payload: unknown): CuratorDecision | null
export function parseSnapResponse(id: string, payload: unknown): CuratorDecision | null
export function parseSnapResponse(id: string, entryTextOrPayload: unknown, maybePayload?: unknown): CuratorDecision | null {
  const entryText = typeof entryTextOrPayload === "string" ? entryTextOrPayload : ""
  const payload = maybePayload !== undefined ? maybePayload : entryTextOrPayload
  if (!payload || typeof payload !== "object") return null
  const answers = (payload as { answers?: unknown }).answers
  if (!answers || typeof answers !== "object") return null
  const labelAns = (answers as Record<string, unknown>).label as { choice?: unknown; confidence?: unknown } | undefined
  const renderAns = (answers as Record<string, unknown>).render as { choice?: unknown; confidence?: unknown } | undefined
  if (!labelAns || !renderAns) return null
  if (typeof labelAns.choice !== "string" || !LABELS.includes(labelAns.choice as Label)) return null
  if (typeof renderAns.choice !== "string" || !RENDER_MODES.includes(renderAns.choice as RenderMode)) return null
  const labelConfidence = asConfidence(labelAns.confidence)
  const renderConfidence = asConfidence(renderAns.confidence)
  return {
    id,
    label: labelAns.choice as Label,
    summary: firstLine(entryText),
    render: renderAns.choice as RenderMode,
    source: "snap",
    ...(labelConfidence !== undefined ? { labelConfidence, confidence: labelConfidence } : {}),
    ...(renderConfidence !== undefined ? { renderConfidence } : {}),
  }
}

/** Parse a legacy chat-completions JSON answer; null when it is not usable. */
export function parseDecision(id: string, raw: string | object): CuratorDecision | null {
  if (raw && typeof raw === "object") return parseSnapResponse(id, "", raw)
  const match = raw.match(/\{[\s\S]*\}/)
  if (!match) return null
  try {
    const json = JSON.parse(match[0]) as Partial<CuratorDecision> & { answers?: unknown }
    // Decisions API shape passed as raw JSON text.
    if (json.answers) return parseSnapResponse(id, typeof json.summary === "string" ? json.summary : "", json)
    if (!json.label || !LABELS.includes(json.label)) return null
    if (!json.render || !RENDER_MODES.includes(json.render)) return null
    const confidence = asConfidence(json.confidence)
    return {
      id,
      label: json.label,
      summary: (json.summary ?? "").slice(0, 200),
      render: json.render,
      source: "snap",
      ...(confidence !== undefined ? { confidence, labelConfidence: confidence } : {}),
    }
  } catch {
    return null
  }
}

export interface CurateOptions extends SavantOptions {
  /** Force the rule fallback without any network call (tests, offline runs). */
  offline?: boolean
  /** Injectable fetch for tests; defaults to global fetch. */
  fetch?: typeof fetch
  /** Alias for fetch, for callers that use the fetchFn name. */
  fetchFn?: typeof fetch
  /** Injectable sleep for retry backoff; defaults to a timer. */
  sleep?: (ms: number) => Promise<void>
  /** Retries on 429/5xx responses. Default 2. */
  maxRetries?: number
  /** Base backoff in ms, doubled per retry. Default 200. */
  retryDelayMs?: number
}

/** Savant's default base is https://api.subq.ai/v1; Decisions lives at <host>/v1/systemone. */
export function snapEndpoint(baseUrl?: string): string {
  const fromEnv = process.env.SUBQ_BASE_URL?.trim()
  const raw = (baseUrl ?? (fromEnv || undefined) ?? "https://api.subq.ai").replace(/\/+$/, "")
  const host = raw.endsWith("/v1") ? raw.slice(0, -3) : raw
  return `${host}/v1/systemone`
}

function stateFor(entry: LogEntry): string {
  const meta = [
    `id: ${entry.id}`,
    `timestamp: ${entry.ts}`,
    `source: ${entry.source}`,
    `kind: ${entry.kind}`,
    ...(entry.refs?.length ? [`refs: ${entry.refs.join(", ")}`] : []),
    ...(entry.blob ? [`blob: ${entry.blob}`] : []),
  ].join("\n")
  return `${meta}\n\n${entry.text.slice(0, 12_000)}`
}

function errorMessage(status: number, bodyText: string): string {
  try {
    const json = JSON.parse(bodyText) as { detail?: { message?: string; error_type?: string } | string; message?: string; error?: string }
    const detail = typeof json.detail === "string" ? json.detail : json.detail?.message ?? json.detail?.error_type
    const msg = detail ?? json.message ?? json.error
    if (msg) return `Snap API ${status}: ${msg}`
  } catch {
    // fall through to raw body
  }
  const trimmed = bodyText.trim().slice(0, 500)
  return trimmed ? `Snap API ${status}: ${trimmed}` : `Snap API ${status}`
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Ask Snap (Decisions API) how to show one entry. Falls back to rules when
 * offline, when no API key is set, or when the Snap call fails; a fallback
 * decision carries source "rules" and, on API failure, the error in `error`.
 */
export async function curate(entry: LogEntry, opts: CurateOptions = {}): Promise<CuratorDecision> {
  if (opts.offline) return ruleDecision(entry)
  const apiKey = opts.apiKey !== undefined ? opts.apiKey.trim() : (process.env.SUBQ_API_KEY?.trim() ?? "")
  if (!apiKey) return ruleDecision(entry)

  const model = opts.model ?? SNAP_MODEL
  const fetchFn = opts.fetch ?? opts.fetchFn ?? globalThis.fetch
  const sleep = opts.sleep ?? defaultSleep
  const maxRetries = opts.maxRetries ?? 2
  const retryDelayMs = opts.retryDelayMs ?? 200
  const url = snapEndpoint(opts.baseUrl)

  const body = {
    model,
    state: stateFor(entry),
    questions: {
      label: {
        type: "choice",
        instructions:
          "Label this coding session log entry. important = the user's words, a decision, a bug, an error, a changed file. routine = ordinary output worth one line. noise = repeated dumps, boilerplate, failed retries with no new information. Never judge by length alone.",
        criteria: {
          important: "the user's words, a decision, a bug, an error, or a changed file",
          routine: "ordinary output worth one line",
          noise: "repeated dumps, boilerplate, or failed retries with no new information",
        },
      },
      render: {
        type: "choice",
        instructions: "Choose how this entry should be shown to a long-context model. Nothing is deleted; this only decides how it is shown.",
        criteria: {
          full: "show the entry in full because it carries signal",
          summary: "show a one-line summary because the detail is ordinary",
          pointer: "show only an id pointer because the entry is noise",
        },
      },
    },
  }

  let lastError = ""
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (attempt > 0) await sleep(retryDelayMs * 2 ** (attempt - 1))
    let res: Response
    try {
      res = await fetchFn(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
      })
    } catch (err) {
      lastError = `Snap request failed: ${(err as Error).message}`
      break
    }
    if (!res.ok) {
      lastError = errorMessage(res.status, await res.text().catch(() => ""))
      if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) continue
      break
    }
    let payload: unknown
    try {
      payload = await res.json()
    } catch {
      lastError = "Snap API returned invalid JSON"
      break
    }
    const decision = parseSnapResponse(entry.id, entry.text, payload)
    if (!decision) {
      lastError = "Snap API returned an invalid or missing answer"
      break
    }
    return decision
  }
  return ruleDecision(entry, lastError || "Snap request failed")
}

/** Curate a batch sequentially, reporting honestly how many used Snap vs rules. */
export async function curateBatch(entries: readonly LogEntry[], opts: CurateOptions = {}): Promise<CurateResult> {
  const decisions: CuratorDecision[] = []
  const errors: string[] = []
  for (const entry of entries) {
    const decision = await curate(entry, opts)
    decisions.push(decision)
    if (decision.error) errors.push(decision.error)
  }
  const viaSnap = decisions.filter((d) => d.source === "snap").length
  return {
    decisions,
    curated: decisions.length,
    viaSnap,
    viaRules: decisions.length - viaSnap,
    errors,
    errorCount: errors.length,
    lastError: errors.length ? errors[errors.length - 1] : null,
  }
}
