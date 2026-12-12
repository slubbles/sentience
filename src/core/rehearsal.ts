import type { SessionLog } from "./log.js"
import { ruleDecision } from "./curator.js"
import { recall, type RecallResult } from "./recall.js"
import { renderLog } from "./render.js"

/**
 * Milestone 14, the mechanical half: a seeded 30-minute session with a
 * decision at minute 2, then a question about it at minute 30. Offline by
 * default - it proves the log, the curator labels and the render all carry
 * the early decision to the prompt verbatim, with no API spend. `--live`
 * (the CLI) additionally makes the one real Savant call and checks the
 * answer cites the early entry.
 */

export const REHEARSAL_QUESTION =
  "What did we decide about the retry logic before the interruption, and what retry limit did we choose?"

export const REHEARSAL_DECISION =
  "DECISION (minute 2): retry jobs at most 3 times with exponential backoff starting at 250ms; never retry non-idempotent POST requests."

const BASE_MS = Date.UTC(2026, 11, 13, 4, 0, 0)
const TOPICS = [
  "checked the upload queue worker and its stalled-job handling",
  "read src/jobs/worker.ts around the retry path",
  "ran the job-queue test suite; two timing tests were flaky",
  "looked at the metrics dashboard for the last hour of jobs",
  "drafted a fix for the worker's backoff calculation",
  "reviewed the queue schema migration that is still pending",
  "searched the log for earlier notes about idempotency keys",
  "noted a slow query in the jobs table scan",
]

export interface SeedResult {
  decisionId: string
  entries: number
  spanMinutes: number
}

/** Write the seeded session into a fresh log; refuses a non-empty one. */
export async function seedRehearsal(log: SessionLog): Promise<SeedResult> {
  await log.refresh()
  if (log.all().length > 0) {
    throw new Error("rehearsal session already has entries; pick a fresh session id")
  }

  const dumpIds: string[] = []
  let decisionId = ""
  const at = (minute: number) => new Date(BASE_MS + minute * 60_000).toISOString()

  await log.append({
    kind: "user",
    source: "rehearsal",
    ts: at(0),
    text: "The upload jobs keep failing on transient errors. Let's fix the retry logic before anything else today.",
  })

  for (let minute = 1; minute <= 30; minute += 1) {
    const topic = TOPICS[minute % TOPICS.length]
    await log.append({
      kind: "tool_result",
      source: "rehearsal",
      ts: at(minute),
      text: `minute ${minute}: ${topic}. Result recorded for later summarising.`,
    })
    if (minute === 2) {
      const decision = await log.append({ kind: "decision", source: "rehearsal", ts: at(2), text: REHEARSAL_DECISION })
      decisionId = decision.id
    }
    if (minute % 6 === 0) {
      // A repeated boilerplate dump: exactly the noise the curator exists for.
      const dump = await log.append({
        kind: "tool_result",
        source: "rehearsal",
        ts: at(minute),
        text: `minute ${minute}: repeated worker heartbeat dump ${"heartbeat ok; queue depth nominal; ".repeat(20)}`,
      })
      dumpIds.push(dump.id)
    }
    await log.append({
      kind: "assistant",
      source: "rehearsal",
      ts: at(minute),
      text: `minute ${minute}: progress noted (${topic}); keeping the retry fix as the next step.`,
    })
  }

  // Rule-fallback labels (no model spend), then the dumps drop to pointers.
  for (const entry of log.all()) {
    const decision = ruleDecision(entry)
    await log.label({ id: entry.id, label: decision.label, summary: decision.summary, render: decision.render })
  }
  for (const id of dumpIds) {
    await log.label({ id, label: "noise", render: "pointer" })
  }

  const entries = log.all()
  const spanMinutes = (Date.parse(entries[entries.length - 1].ts) - Date.parse(entries[0].ts)) / 60_000
  return { decisionId, entries: entries.length, spanMinutes }
}

export interface RehearsalOptions {
  /** Spend one Savant call and grade its citation. Off by default. */
  live?: boolean
  /** Injectable recall for tests; defaults to the real Savant recall. */
  recallQuestion?: (log: SessionLog, question: string) => Promise<RecallResult>
}

export interface RehearsalReport extends SeedResult {
  question: string
  /** The minute-2 decision is rendered in full, not just pointed at. */
  decisionRenderedInFull: boolean
  /** expand(): the raw entry still reads back verbatim after labelling. */
  decisionVerbatim: boolean
  renderedTokens: number
  live: boolean
  /** Live only: the answer mentions the chosen limit. */
  answerMentionsLimit: boolean
  /** Live only: the answer cites the decision entry as [00000N]. */
  citationFound: boolean
  answer?: string
  promptTokens?: number
  ok: boolean
}

/** Seed a fresh session, then ask the minute-30 question about minute 2. */
export async function runRehearsal(log: SessionLog, opts: RehearsalOptions = {}): Promise<RehearsalReport> {
  const seed = await seedRehearsal(log)
  const rendered = renderLog(log.all())
  const decisionRenderedInFull = rendered.included.includes(seed.decisionId) && rendered.text.includes(REHEARSAL_DECISION)
  const decisionVerbatim = log.get(seed.decisionId)?.text === REHEARSAL_DECISION

  const base: RehearsalReport = {
    ...seed,
    question: REHEARSAL_QUESTION,
    decisionRenderedInFull,
    decisionVerbatim,
    renderedTokens: rendered.tokens,
    live: opts.live ?? false,
    answerMentionsLimit: false,
    citationFound: false,
    ok: decisionRenderedInFull && decisionVerbatim && seed.spanMinutes >= 30,
  }
  if (!opts.live) return base

  const recallQuestion = opts.recallQuestion ?? ((l, q) => recall(l, q))
  const result = await recallQuestion(log, REHEARSAL_QUESTION)
  const citationFound = result.answer.includes(`[${seed.decisionId}]`)
  const answerMentionsLimit = /\b3 times\b|\bthree\b/i.test(result.answer)
  return {
    ...base,
    answer: result.answer,
    promptTokens: result.promptTokens,
    answerMentionsLimit,
    citationFound,
    ok: base.ok && citationFound && answerMentionsLimit,
  }
}
