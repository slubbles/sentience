import type { EntryKind, SessionLog } from "./log.js"
import type { Settings } from "../hands/permissions.js"
import { REHEARSAL_DECISION, REHEARSAL_QUESTION, seedRehearsal, type SeedResult } from "./rehearsal.js"
import { renderLog } from "./render.js"
import { estimateTokens } from "./tokens.js"

/**
 * Milestone 14/15 prep: the two-minute demo as data, plus the preflight a
 * recording needs. Locked decisions shape the script - there is no local
 * web page (the agents are the front doors), so the install beat is the
 * MCP wiring check, and the memory beat is the seeded minute-2 decision
 * from the rehearsal, asked live on camera.
 */

export interface DemoStep {
  at: string
  say: string
  do: string
}

const QUESTION_SAY = "What did we decide about the retry logic before I interrupted you?"

export const DEMO_STEPS: DemoStep[] = [
  {
    at: "0:00",
    say: "I can talk to my coding agent. It sees my screen. And it never forgets.",
    do: "Open the agent (Hermes or OpenCode) with the sentience MCP server connected; voice on.",
  },
  {
    at: "0:10",
    say: "One MCP entry, and the agent has a memory that never forgets.",
    do: "Show `sentience doctor` (key set, log path) - no web page, the agent is the front door.",
  },
  {
    at: "0:20",
    say: "Open YouTube and search lo-fi beats.",
    do: "Browser hands in real Chrome: open, type, play. (Needs browserControl: \"always\".)",
  },
  {
    at: "0:35",
    say: "Read the auth code in this repo and tell me what's wrong.",
    do: "The attached agent session reads the repo; voice narrates the result. Interrupt it mid-work.",
  },
  {
    at: "1:05",
    say: QUESTION_SAY,
    do: "Savant answers from the seeded session (`sentience demo --seed`), citing the minute-2 entry; the `[N prompt tokens | ...]` footer is the proof. No RAG, no chunking.",
  },
  {
    at: "1:35",
    say: "Fix it and run the tests.",
    do: "Hand the work order to the attached agent session; voice reports back when it lands.",
  },
  {
    at: "1:55",
    say: "No RAG, no chunking, no summarization. One context, the whole session.",
    do: "Close on the repo link: github.com/slubbles/sentience",
  },
]

/** The exact question the seeded demo session is built to answer. */
export const DEMO_QUESTION = REHEARSAL_QUESTION

export function formatDemoScript(): string {
  const lines = DEMO_STEPS.map((s) => `${s.at}  SAY: "${s.say}"\n      DO:  ${s.do}`)
  return `Two-minute demo script (milestones 14-15)\n\n${lines.join("\n")}\n`
}

export interface DemoReadinessInput {
  apiKey: string | undefined
  settings: Settings
  settingsPath: string
  /** Entries already in the demo session; 0 is fine before --seed. */
  sessionEntries: number
}

export interface DemoReadiness {
  ok: boolean
  issues: string[]
  warnings: string[]
}

/**
 * Preflight for a recording, pure so it is testable offline. Only the
 * browser hands gate the script: the YouTube beat cannot ask permission
 * mid-voice-turn. Desktop hands appear in no scripted beat, so they warn
 * rather than block.
 */
export function checkDemoReadiness(input: DemoReadinessInput): DemoReadiness {
  const issues: string[] = []
  const warnings: string[] = []
  if (!input.apiKey) issues.push("SUBQ_API_KEY is missing - recall (the memory beat) cannot run")
  if (input.settings.browserControl !== "always") {
    issues.push(
      `browserControl is "${input.settings.browserControl}" - set it to "always" in ${input.settingsPath} or the YouTube beat will refuse`,
    )
  }
  if (input.settings.desktopControl !== "always") {
    warnings.push(
      `desktopControl is "${input.settings.desktopControl}" - fine unless you ad-lib a desktop beat; set "always" in ${input.settingsPath} to be safe`,
    )
  }
  if (input.sessionEntries === 0) {
    warnings.push("demo session is empty - run `sentience demo --seed` to plant the minute-2 decision")
  }
  return { ok: issues.length === 0, issues, warnings }
}

export interface DemoSeedOptions {
  /** Target rendered prompt tokens. Omit for the small default seed. */
  tokens?: number
  /** Alias for tokens. */
  targetTokens?: number
}

export interface DemoSeedResult extends SeedResult {
  /** Estimated rendered prompt tokens (renderLog, chars/4 estimate). */
  promptTokens: number
  renderedTokens: number
  /** Requested token target, large seeds only. */
  targetTokens?: number
}

/** Default size of `sentience demo --seed --large`, in rendered prompt tokens. */
export const LARGE_DEMO_TOKENS = 500_000

const LARGE_SOURCES = ["demo-seed", "agent", "tool"] as const

const DIRS = [
  "src/jobs", "src/api", "src/core", "src/auth", "src/db", "src/queue",
  "src/billing", "src/search", "src/ui", "src/workers", "src/http", "src/cache",
  "tests", "scripts", "config",
]
const BASENAMES = [
  "worker", "handler", "session", "render", "client", "store", "queue", "retry",
  "webhook", "ledger", "search", "upload", "audit", "metrics", "scheduler",
  "dispatcher", "paginator", "validator", "consumer", "outbox",
]
const EXTENSIONS = [".ts", ".ts", ".ts", ".tsx", ".mjs"]
const FUNCTIONS = [
  "processUploadJob", "retryWithBackoff", "parseWebhookPayload", "validateSessionToken",
  "flushOutboxBatch", "reconcileLedger", "claimNextJob", "scheduleRetry", "renderLogView",
  "paginateJobs", "indexDocument", "verifySignature", "rotateExpiredSessions", "compactJournal",
  "resolveTenant", "applyBackoffJitter", "drainQueue", "buildSearchQuery", "priceInvoice",
  "archiveColdJobs", "sanitizeUploadName", "leaseHeartbeat", "mergePreferences", "exportReport",
]
const MODULES = [
  "job queue", "upload pipeline", "webhook inbox", "session store", "ledger writer",
  "search indexer", "billing runner", "cache warmer", "report exporter", "audit trail",
  "notification fanout", "thumbnail worker", "import wizard", "metrics aggregator",
]
const ERROR_KINDS = [
  "TimeoutError", "ECONNRESET", "TypeError", "AssertionError", "RangeError",
  "FetchError", "DeadlockError", "ValidationError", "QuotaExceededError", "StreamClosedError",
]
const ERROR_MESSAGES = [
  (n: (a: number, b: number) => number) => `upstream took ${n(2000, 12000)}ms to answer request ${hex(n)}`,
  (n: (a: number, b: number) => number) => `cannot read property "${["batch", "result", "payload", "cursor", "lease", "tenantId"][n(0, 5)]}" of undefined at batch ${n(100, 9999)}`,
  (n: (a: number, b: number) => number) => `expected ${n(2, 900)} rows but found ${n(0, 40)} after replay ${n(1, 12)}`,
  (n: (a: number, b: number) => number) => `connection refused on port ${n(3000, 9999)} after ${n(3, 60)} attempts`,
  (n: (a: number, b: number) => number) => `lock wait ${n(120, 9000)}ms exceeded budget for job ${n(100000, 999999)}`,
  (n: (a: number, b: number) => number) => `payload checksum mismatch for chunk ${n(1, 4096)} (wanted ${n(100, 65535)}, got ${n(100, 65535)})`,
]
const TEST_NAMES = [
  "retries transient failures with backoff", "deduplicates webhook redelivery",
  "expires stale sessions after the idle window", "paginates past the cursor boundary",
  "rejects uploads over the size limit", "drains the outbox in order",
  "keeps ledger totals balanced after replay", "backs off when the queue is saturated",
  "refreshes the cache exactly once per write", "indexes documents with tenant isolation",
  "does not retry non-idempotent POST requests", "recovers a dead worker lease",
  "exports a report filtered by date range", "throttles tenants over quota",
  "preserves order across parallel consumers", "compacts the journal under pressure",
]
const BUILD_TOOLS = ["vite build", "npm run build", "tsc -p tsconfig.json && vite build", "rollup -c"]
const BURIED_DECISIONS: { at: number; text: string }[] = [
  { at: 0.22, text: "DECISION: cache paginated job lists for 90 seconds and invalidate on any write to the jobs table; do not cache individual job payloads." },
  { at: 0.45, text: "DECISION: keep Postgres as the source of truth and Redis only as a lease cache, so a cache flush never loses a claimed job." },
  { at: 0.68, text: "DECISION: cap page size at 250 rows and always return an opaque cursor; offset paging is banned on the jobs endpoint." },
  { at: 0.87, text: "DECISION: ship migration 0042 behind the jobs_v2 feature flag and compare counts for one week before dropping the old column." },
]

type Rng = () => number

function mulberry32(seed: number): Rng {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function hex(n: (a: number, b: number) => number): string {
  return n(0x1000, 0xfffff).toString(16)
}

function pick<T>(rng: Rng, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]
}

function int(rng: Rng, lo: number, hi: number): number {
  return lo + Math.floor(rng() * (hi - lo + 1))
}

function filePath(rng: Rng): string {
  return `${pick(rng, DIRS)}/${pick(rng, BASENAMES)}${int(rng, 1, 9) > 7 ? `-${int(rng, 2, 12)}` : ""}${pick(rng, EXTENSIONS)}`
}

function codeLine(rng: Rng, seq: number): string {
  const fn = pick(rng, FUNCTIONS)
  const mod = pick(rng, MODULES)
  const file = filePath(rng)
  const lines = [
    `  const attempt${int(rng, 1, 9)} = await ${fn}({ jobId: ${int(rng, 10000, 999999)}, tenant: "${mod}" })`,
    `  // ${mod} step ${seq}: guard the empty batch before ${fn} touches ${file}`,
    `  if (batch.length === 0) return { skipped: ${int(rng, 10, 900)}, reason: "empty-batch-${seq}" }`,
    `  logger.debug("${fn}", { seq: ${seq}, tookMs: ${int(rng, 4, 2800)}, queue: "${pick(rng, ["uploads", "webhooks", "reports", "jobs"])}" })`,
    `  const cursor = page.cursor ?? "${hex((a, b) => int(rng, a, b))}"`,
    `  await store.markProcessed(id, { attempt: ${int(rng, 1, 5)}, at: "2026-12-13T${String(int(rng, 0, 23)).padStart(2, "0")}:${String(int(rng, 0, 59)).padStart(2, "0")}:00Z" })`,
    `  return ${fn}Result(rows.slice(${int(rng, 0, 50)}, ${int(rng, 51, 400)})) // ${file}:${int(rng, 40, 1800)}`,
    `  throw new Error("${pick(rng, ERROR_KINDS)} in ${fn} after ${int(rng, 2, 9)} tries (seq ${seq})")`,
    `  const jitterMs = Math.floor(Math.min(4000, ${int(rng, 100, 900)} * 2 ** attempt) * (${(rng() + 0.5).toFixed(2)}))`,
    `  metrics.counter("${pick(rng, ["job.retried", "job.done", "job.dead", "cache.hit", "cache.miss"])}", 1)`,
  ]
  return pick(rng, lines)
}

function discussionParagraph(rng: Rng, seq: number): string {
  const mod = pick(rng, MODULES)
  const fn = pick(rng, FUNCTIONS)
  const file = filePath(rng)
  const sentences = [
    `For the ${mod}, I want ${fn} to stay the single entry point so ${file} does not grow a second code path that behaves differently under retries.`,
    `The risk is a replay at seq ${seq} double-applying a write, so the idempotency key needs to be checked before any side effect, not after.`,
    `That still leaves the ${int(rng, 2, 30)} minute window where two workers could claim the same batch, which is why the lease heartbeat matters more than the timeout value.`,
    `If ${file} is quiet for ${int(rng, 5, 240)} seconds we should log the backlog depth instead of raising, because operators need the trend before they need an alarm.`,
    `A cheaper option is to sample ${int(rng, 1, 20)} percent of traces, but that hides exactly the rare ${pick(rng, ERROR_KINDS)} path we keep debugging.`,
    `Keep the response shape stable for callers in ${mod}: adding a field is fine, renaming one breaks the ${pick(rng, ["mobile client", "partner webhook", "admin console", "exporter"])} silently.`,
    `We measured ${int(rng, 40, 1900)}ms at p95 for ${fn} last run, so the fix should target allocation in the hot loop rather than adding another cache layer.`,
    `The migration in ${file} can stay backwards compatible if the old column is kept nullable until the ${pick(rng, ["flag flip", "weekly replay", "backfill job", "release train"])}.`,
  ]
  void seq
  return pick(rng, sentences)
}

interface GeneratedEntry {
  kind: EntryKind
  source: string
  text: string
}

function generateEntry(rng: Rng, desiredChars: number, seq: number): GeneratedEntry {
  const roll = rng()
  const file = filePath(rng)
  const fn = pick(rng, FUNCTIONS)
  if (roll < 0.24) {
    const start = int(rng, 1, 1400)
    const lines = [
      `${file} lines ${start}-${start + int(rng, 80, 420)} (of ${start + int(rng, 500, 4000)})`,
      `export async function ${fn}(input: JobInput, ctx: Ctx) {`,
    ]
    let lineNo = start
    while (lines.join("\n").length < desiredChars) {
      lines.push(`${lineNo}: ${codeLine(rng, seq + lineNo)}`)
      lineNo += int(rng, 1, 4)
    }
    lines.push("}")
    return { kind: "file_read", source: pick(rng, LARGE_SOURCES), text: lines.join("\n") }
  }
  if (roll < 0.42) {
    const passed = int(rng, 20, 420)
    const failed = rng() < 0.18 ? int(rng, 1, 6) : 0
    const lines = [
      `$ npm test -- ${file}`,
      ` RUN  v${int(rng, 1, 4)}.${int(rng, 0, 9)}.${int(rng, 0, 9)}  ${file}`,
    ]
    let i = 0
    while (lines.join("\n").length < desiredChars) {
      const name = pick(rng, TEST_NAMES)
      lines.push(`${failed > 0 && i % int(rng, 11, 23) === 0 ? " FAIL" : " PASS"} ${file} > ${name} (${int(rng, 8, 2400)}ms)`)
      lines.push(`   seq=${seq + i} shard=${int(rng, 1, 8)}/${int(rng, 3, 12)} retries=${int(rng, 0, 3)}`)
      i += 1
    }
    lines.push(` Test Files  ${int(rng, 3, 40)} passed (${int(rng, 3, 40)})`)
    lines.push(`      Tests  ${passed} passed${failed ? `, ${failed} failed` : ""} (${passed + failed})`)
    lines.push(`   Duration  ${(int(rng, 20, 900) / 10).toFixed(1)}s`)
    return { kind: "tool_result", source: "tool", text: lines.join("\n") }
  }
  if (roll < 0.54) {
    const err = pick(rng, ERROR_KINDS)
    const makeMsg = pick(rng, ERROR_MESSAGES)
    const lines = [
      `${err}: ${makeMsg((a, b) => int(rng, a, b))}`,
      `    at ${fn} (${file}:${int(rng, 20, 1900)}:${int(rng, 2, 90)})`,
      `    at processJob (${pick(rng, DIRS)}/worker.ts:${int(rng, 20, 900)}:${int(rng, 2, 80)})`,
      `    at drainQueue (src/queue/dispatcher.ts:${int(rng, 20, 700)}:${int(rng, 2, 70)})`,
      `  requestId=${hex((a, b) => int(rng, a, b))} tenant=${pick(rng, ["acme", "globex", "initech", "umbrella", "hooli"])} attempt=${int(rng, 1, 6)}`,
    ]
    while (lines.join("\n").length < desiredChars) {
      lines.push(`    at ${pick(rng, FUNCTIONS)} (${filePath(rng)}:${int(rng, 2, 2200)}:${int(rng, 2, 99)})`)
      lines.push(`  cause: ${makeMsg((a, b) => int(rng, a, b))} (frame seq ${seq + lines.length})`)
    }
    lines.push(`Node.js v${int(rng, 20, 24)}.${int(rng, 0, 15)}.0`)
    return { kind: "tool_result", source: "tool", text: lines.join("\n") }
  }
  if (roll < 0.69) {
    const lines = [
      `assistant: Working through the ${pick(rng, MODULES)} in ${file} now.`,
      discussionParagraph(rng, seq),
    ]
    while (lines.join("\n").length < desiredChars) {
      lines.push(discussionParagraph(rng, seq + lines.length))
      lines.push(`Next step candidate ${int(rng, 1, 99)}: check ${pick(rng, FUNCTIONS)} against the ${int(rng, 2, 14)} cases in ${filePath(rng)}.`)
    }
    return { kind: "assistant", source: "agent", text: lines.join("\n\n") }
  }
  if (roll < 0.82) {
    const lines = [
      `$ git diff --stat HEAD~${int(rng, 1, 3)}..HEAD -- ${file}`,
      ` ${file} | ${int(rng, 20, 400)} ++++++++++++++++++++++++-------------`,
      "",
      `diff --git a/${file} b/${file}`,
      `--- a/${file}`,
      `+++ b/${file}`,
      `@@ -${int(rng, 10, 900)},${int(rng, 8, 60)} +${int(rng, 10, 900)},${int(rng, 8, 60)} @@ export async function ${fn}`,
    ]
    let i = 0
    while (lines.join("\n").length < desiredChars) {
      lines.push(`-  const stale${i} = await load${pick(rng, FUNCTIONS)}(${int(rng, 100, 99999)})`)
      lines.push(`+  const fresh${i} = await ${pick(rng, FUNCTIONS)}({ id: ${int(rng, 10000, 999999)}, seq: ${seq + i} })`)
      lines.push(`   // ${pick(rng, MODULES)}: keep behavior identical for existing callers (${int(rng, 100, 4000)}ms budget)`)
      i += 1
    }
    lines.push(`diff --git a/${filePath(rng)} b/${filePath(rng)} (index ${hex((a, b) => int(rng, a, b))}..${hex((a, b) => int(rng, a, b))})`)
    return { kind: "tool_result", source: "tool", text: lines.join("\n") }
  }
  if (roll < 0.91) {
    const tool = pick(rng, BUILD_TOOLS)
    const lines = [
      `$ ${tool}`,
      `transforming... ${fn} routes in ${pick(rng, DIRS)}`,
    ]
    while (lines.join("\n").length < desiredChars) {
      const asset = `${pick(rng, BASENAMES)}-${hex((a, b) => int(rng, a, b))}.js`
      lines.push(`dist/assets/${asset}  ${int(rng, 12, 1800)}.${int(rng, 10, 99)} kB | gzip: ${int(rng, 4, 500)}.${int(rng, 10, 99)} kB`)
      lines.push(`  module ${filePath(rng)}:${int(rng, 10, 2000)} transformed in ${int(rng, 3, 800)}ms (seq ${seq + lines.length})`)
    }
    lines.push(`built in ${(int(rng, 40, 600) / 10).toFixed(1)}s with ${int(rng, 0, 4)} warning(s)`)
    return { kind: "tool_result", source: "tool", text: lines.join("\n") }
  }
  if (roll < 0.97) {
    const lines = [
      `tool_call ${pick(rng, ["search_code", "read_file", "run_command", "edit_file"])} ${file}`,
      `${" ".repeat(2)}{"pattern": "${fn}", "path": "${pick(rng, DIRS)}", "limit": ${int(rng, 20, 400)}, "seq": ${seq}}`,
    ]
    while (lines.join("\n").length < desiredChars) {
      lines.push(`  match ${filePath(rng)}:${int(rng, 10, 2500)} ${pick(rng, FUNCTIONS)} (${int(rng, 2, 300)}ms)`)
      lines.push(`  context: ${discussionParagraph(rng, seq + lines.length)}`)
    }
    return { kind: "tool_call", source: "agent", text: lines.join("\n") }
  }
  const lines = [
    `user: Please look at ${file} and the ${pick(rng, MODULES)} path. The ${fn} behavior changed in the last release and I want the cause, not a rewrite.`,
    `Constraints: keep the public shape, add a test for seq ${seq}, and do not touch ${pick(rng, DIRS)} config in the same change.`,
  ]
  while (lines.join("\n").length < desiredChars) {
    lines.push(discussionParagraph(rng, seq + lines.length))
  }
  return { kind: "user", source: pick(rng, LARGE_SOURCES), text: lines.join("\n") }
}

const LARGE_BASE_MS = Date.UTC(2026, 11, 13, 4, 0, 0)

/** Seed a fresh log until the rendered prompt reaches targetTokens (chars/4, as render.ts estimates). */
export async function seedLargeDemoSession(log: SessionLog, targetTokens: number): Promise<DemoSeedResult> {
  if (!Number.isFinite(targetTokens) || targetTokens <= 0) {
    throw new Error(`seed tokens must be a positive number, got ${targetTokens}`)
  }
  await log.refresh()
  if (log.all().length > 0) {
    throw new Error("demo session already has entries; pick a fresh session id")
  }
  const target = Math.floor(targetTokens)
  const rng = mulberry32(0x5eed1234)
  let cursorMs = LARGE_BASE_MS
  let renderedTokens = 0
  let decisionId = ""
  let seq = 0

  const appendEntry = async (entry: GeneratedEntry): Promise<string> => {
    cursorMs += int(rng, 12, 75) * 1000
    const ts = new Date(cursorMs).toISOString()
    const id = String(log.all().length + 1).padStart(6, "0")
    const head = `[${id} ${ts} ${entry.source}/${entry.kind}]`
    renderedTokens += estimateTokens(`${head}\n${entry.text}`)
    const written = await log.append({ kind: entry.kind, source: entry.source, ts, text: entry.text })
    seq += 1
    return written.id
  }

  const opening: GeneratedEntry = {
    kind: "user",
    source: "agent",
    text: "The upload jobs keep failing on transient errors. Let's fix the retry logic before anything else today, then work through the queue, billing and search changes in this session.",
  }
  await appendEntry(opening)
  decisionId = await appendEntry({ kind: "decision", source: "demo-seed", text: REHEARSAL_DECISION })

  let nextDecision = 0
  while (renderedTokens < target) {
    const remaining = target - renderedTokens
    const desiredTokens = remaining < 1400 ? remaining : int(rng, 260, 950)
    await appendEntry(generateEntry(rng, desiredTokens * 4, seq))
    while (nextDecision < BURIED_DECISIONS.length && renderedTokens >= BURIED_DECISIONS[nextDecision].at * target) {
      await appendEntry({ kind: "decision", source: "demo-seed", text: BURIED_DECISIONS[nextDecision].text })
      nextDecision += 1
    }
  }

  const entries = log.all()
  const spanMinutes = entries.length > 1 ? (Date.parse(entries[entries.length - 1].ts) - Date.parse(entries[0].ts)) / 60_000 : 0
  // Verify with the real renderer rather than trusting the running estimate.
  const rendered = renderLog(entries)
  return { decisionId, entries: entries.length, spanMinutes, promptTokens: rendered.tokens, renderedTokens: rendered.tokens, targetTokens: target }
}

/** Seed the recording session. No options: the small rehearsal log (unchanged). With tokens: a large deterministic session sized to that rendered token target. */
export async function seedDemoSession(log: SessionLog, opts: DemoSeedOptions = {}): Promise<DemoSeedResult> {
  const target = opts.targetTokens ?? opts.tokens
  if (target !== undefined) return seedLargeDemoSession(log, target)
  const seed = await seedRehearsal(log)
  const rendered = renderLog(log.all())
  return { ...seed, promptTokens: rendered.tokens, renderedTokens: rendered.tokens }
}
