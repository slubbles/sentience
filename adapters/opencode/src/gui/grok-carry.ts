/**
 * Phonic Voice — Grok only. What a Grok call leaves for the next one when it
 * ends with work still out: results that came back but were not spoken yet,
 * and background jobs (spawn_task children, or the main session still working
 * on an ask_opencode that outlasted its wait) that had not finished.
 *
 * The next Grok call on the same session tells the results first and keeps
 * watching the jobs, so nothing the caller dispatched goes unreported.
 * Pure (storage injected) so it can be tested in Node.
 */

export interface CarriedJob {
  id: string
  title: string
  startedAt: number
  /** The call's own coding session (an ask that outlasted its wait), not a spawned child. */
  main?: boolean
}

export interface GrokCarry {
  results: { text: string; at: number }[]
  jobs: CarriedJob[]
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

const RESULT_MAX_AGE_MS = 24 * 60 * 60_000
const JOB_MAX_AGE_MS = 3 * 60 * 60_000
const MAX_RESULTS = 10

const key = (sessionID: string) => `phonic-voice:grok-carry:${sessionID}`

export function loadCarry(storage: StorageLike | undefined, sessionID: string, now = Date.now()): GrokCarry {
  const empty: GrokCarry = { results: [], jobs: [] }
  if (!storage || !sessionID) return empty
  try {
    const raw = storage.getItem(key(sessionID))
    if (!raw) return empty
    const parsed = JSON.parse(raw) as Partial<GrokCarry>
    const results = (Array.isArray(parsed.results) ? parsed.results : [])
      .filter((r) => r && typeof r.text === "string" && r.text.trim() && typeof r.at === "number" && now - r.at < RESULT_MAX_AGE_MS)
      .slice(-MAX_RESULTS)
    const jobs = (Array.isArray(parsed.jobs) ? parsed.jobs : []).filter(
      (j) => j && typeof j.id === "string" && j.id && typeof j.startedAt === "number" && now - j.startedAt < JOB_MAX_AGE_MS,
    )
    return { results, jobs: jobs.map((j) => ({ id: j.id, title: typeof j.title === "string" ? j.title : "a job", startedAt: j.startedAt, ...(j.main ? { main: true } : {}) })) }
  } catch {
    return empty
  }
}

export function saveCarry(storage: StorageLike | undefined, sessionID: string, carry: GrokCarry): void {
  if (!storage || !sessionID) return
  try {
    if (carry.results.length === 0 && carry.jobs.length === 0) storage.removeItem(key(sessionID))
    else storage.setItem(key(sessionID), JSON.stringify({ results: carry.results.slice(-MAX_RESULTS), jobs: carry.jobs }))
  } catch {
    // Storage full or blocked: nothing to carry.
  }
}

/** Merges new leftovers into what is already stored (a call can end twice before the next starts). */
export function addToCarry(storage: StorageLike | undefined, sessionID: string, extra: GrokCarry, now = Date.now()): void {
  const current = loadCarry(storage, sessionID, now)
  const jobs = [...current.jobs]
  for (const job of extra.jobs) if (!jobs.some((j) => j.id === job.id)) jobs.push(job)
  saveCarry(storage, sessionID, { results: [...current.results, ...extra.results], jobs })
}

/** The line the job watcher speaks when a job is done. */
export function jobFinishedLine(job: { title: string; main?: boolean }, said: string): string {
  const what = job.main ? "The coding session finished your earlier request." : `The job "${job.title}" finished.`
  return said ? `${what} ${said.slice(0, 600)}` : `${what} It did not say anything.`
}
