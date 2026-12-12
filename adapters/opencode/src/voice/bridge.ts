export interface AskResult {
  text: string
  truncated: boolean
  timedOut: boolean
}

/**
 * The slice of the plugin context that `askSession` needs. The `client` input
 * accepts either the server plugin's `ctx` itself (`{ session, event }`) or its
 * `ctx.session` domain on its own.
 */
export interface AskSession {
  prompt(
    input: {
      readonly sessionID: string
      readonly text: string
      /** Attachments by server-side file: URL, data: URL or media: ref. */
      readonly files?: ReadonlyArray<{ readonly uri: string; readonly name?: string }>
    },
    options?: { readonly signal?: AbortSignal },
  ): Promise<unknown>
  context(input: { readonly sessionID: string }): Promise<readonly unknown[]>
}

export interface AskEvent {
  subscribe(options?: {
    readonly types?: readonly string[]
    readonly signal?: AbortSignal
  }): AsyncIterable<unknown>
}

export interface AskContext {
  readonly session: AskSession
  readonly event?: AskEvent
}

export type AskClient = AskContext | AskSession

type EventLike = AskEvent
type ClientLike = AskSession

const DEFAULT_TIMEOUT_MS = 120_000
const POLL_INTERVAL_MS = 500
const MAX_RESULT_CHARS = 6_000

const TERMINAL_EVENT_TYPES = new Set([
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
])

interface SessionPart {
  readonly type?: string
  readonly text?: string
  readonly name?: string
  readonly state?: {
    readonly status?: string
    readonly input?: Record<string, unknown>
    readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>
    readonly error?: { readonly message?: string }
  }
}

interface SessionMessage {
  readonly type?: string
  readonly text?: string
  readonly content?: ReadonlyArray<SessionPart>
  readonly time?: { readonly created?: number; readonly completed?: number }
}

interface TurnResult {
  readonly messages: readonly SessionMessage[]
  readonly timedOut: boolean
}

class WaitTimeout extends Error {
  constructor() {
    super("Timed out waiting for OpenCode.")
    this.name = "TimeoutError"
  }
}

/**
 * Posts `text` as a normal user prompt in `sessionID`, waits for that turn to
 * finish, and returns the final assistant text (first 6000 characters).
 *
 * The OpenCode event stream is the fast path; a 500 ms message poll runs
 * alongside it so a missed event cannot hang the call. Both paths stop on
 * `timeoutMs` and reject with an AbortError when `signal` aborts.
 */
export async function askSession(input: {
  client: AskClient
  sessionID: string
  text: string
  /** Files to attach, as server-readable file: URLs. */
  files?: ReadonlyArray<{ readonly uri: string; readonly name?: string }>
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<AskResult> {
  throwIfAborted(input.signal)

  const { session, event } = resolveClient(input.client)
  const timeoutMs = Math.max(1, input.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const deadline = Date.now() + timeoutMs

  const before = await readMessages(session, input.sessionID)

  const payload = {
    sessionID: input.sessionID,
    text: input.text,
    ...(input.files && input.files.length > 0 ? { files: input.files } : {}),
  }

  try {
    await raceDeadline(
      session.prompt(payload, { signal: input.signal }),
      deadline,
      input.signal,
    )
  } catch (error) {
    if (error instanceof WaitTimeout) return timedOut()
    throw error
  }

  const turn = await waitForTurn(session, event, input.sessionID, before.length, deadline, input.signal)
  if (turn.timedOut) return timedOut()

  const spoken = extractAssistantText(turn.messages, before.length)
  // A turn that ends on tool work often has no closing prose. Describe what it
  // actually did so the voice agent has something true to say.
  const text = spoken || describeTools(turn.messages, before.length)
  const truncated = text.length > MAX_RESULT_CHARS
  return {
    text: truncated ? text.slice(0, MAX_RESULT_CHARS) : text,
    truncated,
    timedOut: false,
  }
}

async function waitForTurn(
  session: ClientLike,
  events: EventLike | undefined,
  sessionID: string,
  baseline: number,
  deadline: number,
  signal?: AbortSignal,
): Promise<TurnResult> {
  if (!events) return pollForTurn(session, sessionID, baseline, deadline, signal)

  // The event stream is the fast path. Polling runs alongside it so a missed,
  // late or dropped event can never leave a voice turn hanging.
  const controller = new AbortController()
  const forwardAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) throw abortError()
    signal.addEventListener("abort", forwardAbort, { once: true })
  }

  const eventWait = waitForEvent(events, sessionID, deadline, controller.signal)
  const pollWait = pollForTurn(session, sessionID, baseline, deadline, controller.signal)
  void eventWait.catch(() => {})
  void pollWait.catch(() => {})

  try {
    let first:
      | { readonly source: "event"; readonly outcome: "done" | "timeout" }
      | { readonly source: "poll"; readonly result: TurnResult }

    try {
      first = await Promise.race([
        eventWait.then((outcome) => ({ source: "event" as const, outcome })),
        pollWait.then((result) => ({ source: "poll" as const, result })),
      ])
    } catch (error) {
      if (isAbort(error)) throw error
      // The event stream failed; polling is still the authority.
      first = { source: "poll", result: await pollWait }
    }

    if (first.source === "poll") return first.result
    if (first.outcome === "done") {
      const messages = await readMessages(session, sessionID)
      if (turnFinished(messages, baseline)) return { messages, timedOut: false }
      // The event overtook message projection; polling is the authority.
      return pollForTurn(session, sessionID, baseline, deadline, signal)
    }
    return { messages: [], timedOut: true }
  } finally {
    signal?.removeEventListener("abort", forwardAbort)
    controller.abort()
  }
}

async function waitForEvent(
  events: EventLike,
  sessionID: string,
  deadline: number,
  signal?: AbortSignal,
): Promise<"done" | "timeout"> {
  const controller = new AbortController()
  const forwardAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) throw abortError()
    signal.addEventListener("abort", forwardAbort, { once: true })
  }

  const iterator = events
    .subscribe({ types: [...TERMINAL_EVENT_TYPES], signal: controller.signal })
    [Symbol.asyncIterator]()

  try {
    for (;;) {
      let next: IteratorResult<unknown>
      try {
        next = await raceDeadline(iterator.next(), deadline, signal)
      } catch (error) {
        if (error instanceof WaitTimeout) return "timeout"
        throw error
      }
      if (next.done) throw new Error("The OpenCode event stream ended before the turn finished.")
      if (isTurnEnd(next.value, sessionID)) return "done"
    }
  } finally {
    signal?.removeEventListener("abort", forwardAbort)
    controller.abort()
    try {
      await iterator.return?.()
    } catch {
      // The stream is already closed; nothing left to release.
    }
  }
}

async function pollForTurn(
  session: ClientLike,
  sessionID: string,
  baseline: number,
  deadline: number,
  signal?: AbortSignal,
): Promise<TurnResult> {
  for (;;) {
    throwIfAborted(signal)
    const messages = await readMessages(session, sessionID)
    throwIfAborted(signal)
    if (turnFinished(messages, baseline)) return { messages, timedOut: false }

    const remaining = deadline - Date.now()
    if (remaining <= 0) return { messages: [], timedOut: true }
    await delay(Math.min(POLL_INTERVAL_MS, remaining), signal)
  }
}

async function readMessages(session: ClientLike, sessionID: string): Promise<readonly SessionMessage[]> {
  const messages = await session.context({ sessionID })
  return messages as unknown as readonly SessionMessage[]
}

function resolveClient(client: AskClient): AskContext {
  return "session" in client ? client : { session: client }
}

/** An idle marker ends a turn. A completed final assistant message is the fallback. */
function turnFinished(messages: readonly SessionMessage[], baseline: number): boolean {
  const fresh = messages.slice(baseline)
  if (fresh.some((message) => message.type === "idle")) return true

  const last = fresh[fresh.length - 1]
  return last?.type === "assistant" && typeof last.time?.completed === "number"
}

/** Walks back to the newest assistant message that actually carries text. */
function extractAssistantText(messages: readonly SessionMessage[], baseline: number): string {
  const assistants = messages.slice(baseline).filter((message) => message.type === "assistant")
  for (let index = assistants.length - 1; index >= 0; index -= 1) {
    const text = assistantText(assistants[index])
    if (text) return text
  }
  return ""
}

/**
 * Turns a tool-only turn into one short, true sentence: which tools ran, any
 * error, and a glimpse of the last result. Used when the session wrote no prose.
 */
function describeTools(messages: readonly SessionMessage[], baseline: number): string {
  const names: string[] = []
  const failures: string[] = []
  let lastOutput = ""

  for (const message of messages.slice(baseline)) {
    if (message.type !== "assistant") continue
    for (const block of message.content ?? []) {
      if (block?.type !== "tool") continue
      const name = typeof block.name === "string" ? block.name : ""
      if (name) names.push(name)
      const state = block.state
      if (state?.status === "error") {
        const detail = typeof state.error?.message === "string" ? state.error.message : ""
        if (detail) failures.push(`${name} failed: ${detail.slice(0, 160)}`)
      }
      if (state?.status === "completed") {
        const text = (state.content ?? [])
          .filter((part) => part?.type === "text" && typeof part.text === "string")
          .map((part) => part.text?.trim() ?? "")
          .filter(Boolean)
          .join(" ")
        if (text) lastOutput = text.slice(0, 300)
      }
    }
  }

  if (names.length === 0) return ""
  const unique = [...new Set(names)].slice(0, 6)
  const parts = [`The session finished without a spoken answer. It used: ${unique.join(", ")}.`]
  if (failures.length > 0) parts.push(`Errors: ${failures.slice(0, 3).join("; ")}.`)
  if (lastOutput) parts.push(`Last result: ${lastOutput}`)
  return parts.join(" ")
}

function assistantText(message: SessionMessage): string {
  const parts: string[] = []
  for (const block of message.content ?? []) {
    if (block?.type === "text" && typeof block.text === "string") {
      const text = block.text.trim()
      if (text) parts.push(text)
    }
  }
  if (parts.length > 0) return parts.join("\n\n")
  return typeof message.text === "string" ? message.text.trim() : ""
}

function isTurnEnd(value: unknown, sessionID: string): boolean {
  const record = asRecord(value)
  if (!record || typeof record.type !== "string" || !TERMINAL_EVENT_TYPES.has(record.type)) return false
  return asRecord(record.data)?.sessionID === sessionID
}

function timedOut(): AskResult {
  return { text: "", truncated: false, timedOut: true }
}

function raceDeadline<T>(promise: Promise<T>, deadline: number, signal?: AbortSignal): Promise<T> {
  const remaining = deadline - Date.now()
  if (remaining <= 0) return Promise.reject(new WaitTimeout())

  return new Promise<T>((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
    }
    const finish = (done: () => void) => {
      if (settled) return
      settled = true
      cleanup()
      done()
    }
    const timer = setTimeout(() => finish(() => reject(new WaitTimeout())), remaining)
    const onAbort = () => finish(() => reject(abortError()))

    if (signal?.aborted) {
      finish(() => reject(abortError()))
      return
    }
    signal?.addEventListener("abort", onAbort, { once: true })

    promise.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    )
  })
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    const onAbort = () => {
      cleanup()
      reject(abortError())
    }

    if (signal?.aborted) {
      cleanup()
      reject(abortError())
      return
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError()
}

function abortError(): Error {
  const error = new Error("The voice turn was cancelled.")
  error.name = "AbortError"
  return error
}

function isAbort(value: unknown): boolean {
  return typeof value === "object" && value !== null && (value as { name?: unknown }).name === "AbortError"
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/**
 * Turns assistant prose into something worth speaking: code fences, diffs,
 * inline code, links, URLs, paths, headings and bullet markers are removed,
 * whitespace is collapsed, and the result is cut on a word boundary.
 */
export function speakable(text: string, maxChars = 600): string {
  let value = text.replace(/\r\n?/g, "\n")

  value = stripFencedCode(value)
  value = stripDiffs(value)
  value = value.replace(/!\[[^\]]*]\([^)]*\)/g, " ")
  value = value.replace(/\[([^\]]+)]\([^)]*\)/g, "$1")
  value = value.replace(/<https?:\/\/[^>]+>/g, " ")
  value = value.replace(/https?:\/\/\S+/g, " ")
  value = value.replace(/`[^`]*`/g, " ")
  value = value.replace(/^\s{0,3}#{1,6}\s+/gm, "")
  value = value.replace(/^\s{0,3}>\s?/gm, "")
  value = value.replace(/^\s*[-*+]\s+/gm, "")
  value = value.replace(/^\s*\d+[.)]\s+/gm, "")
  value = value.replace(/^\s*([-*_])\1{2,}\s*$/gm, "")
  value = value.replace(/\*\*|__|~~|\*|_/g, "")
  value = value.replace(/\b[A-Za-z]:\\[^\s]+/g, " ")
  value = value.replace(/\b[\w.-]+(?:[\\/][\w.-]+)+\b/g, " ")
  value = value.replace(
    /\b[\w-]+\.(?:tsx?|jsx?|mjs|cjs|json|md|mdx|css|scss|less|html?|py|rb|go|rs|java|kt|c|h|cpp|hpp|cs|php|sh|ps1|bat|yml|yaml|toml|ini|env|sql|xml|txt|log|lock)\b/gi,
    " ",
  )
  value = value.replace(/`/g, "")
  value = value.replace(/\s+/g, " ").trim()

  return cutOnWord(value, maxChars)
}

/**
 * A gentler cleanup for when `speakable` strips everything: keeps words and
 * paths, drops only code fences and markdown noise. Used as a last resort so a
 * real answer is never spoken as "nothing to say".
 */
export function loose(text: string, maxChars = 600): string {
  let value = text.replace(/\r\n?/g, "\n")
  value = stripFencedCode(value)
  value = value.replace(/!\[[^\]]*]\([^)]*\)/g, " ")
  value = value.replace(/\[([^\]]+)]\([^)]*\)/g, "$1")
  value = value.replace(/^\s{0,3}#{1,6}\s+/gm, "")
  value = value.replace(/^\s*[-*+]\s+/gm, "")
  value = value.replace(/\*\*|__|~~/g, "")
  value = value.replace(/\s+/g, " ").trim()
  return cutOnWord(value, maxChars)
}

function stripFencedCode(text: string): string {
  return text.replace(/```[^\n]*\n?[\s\S]*?```/g, " ").replace(/~~~[^\n]*\n?[\s\S]*?~~~/g, " ").replace(/```[\s\S]*$/g, " ")
}

function stripDiffs(text: string): string {
  const kept: string[] = []
  let inDiff = false

  for (const line of text.split("\n")) {
    if (/^\s*(diff --git |index [0-9a-f]{7,}|@@ )/.test(line) || /^\s*(---|\+\+\+)\s+\S/.test(line)) {
      inDiff = true
      continue
    }
    if (inDiff) {
      if (/^[+\-\\ ]/.test(line) || line.trim() === "") continue
      inDiff = false
    }
    kept.push(line)
  }

  return kept.join("\n")
}

function cutOnWord(value: string, maxChars: number): string {
  const limit = Math.max(0, Math.floor(maxChars))
  if (limit === 0) return ""
  if (value.length <= limit) return value

  const slice = value.slice(0, limit)
  const boundary = slice.lastIndexOf(" ")
  const cut = boundary > limit / 2 ? slice.slice(0, boundary) : slice
  return cut.replace(/[\s,;:.!?–-]+$/, "").trim()
}
