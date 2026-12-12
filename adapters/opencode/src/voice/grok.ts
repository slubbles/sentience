/**
 * Phonic Voice — Grok Voice (xAI realtime speech-to-speech) engine.
 *
 * Same contract as `phonic.ts` and `gemini.ts`: the window feeds microphone
 * frames in, gets audio chunks and events out, and hands back tool results.
 * Adds push-to-talk: `pttPress()` / `pttRelease()`.
 *
 * Protocol (docs.x.ai speech-to-speech and ephemeral-tokens pages only):
 * - The window has no headers on a WebSocket, so it authenticates with an
 *   ephemeral client secret in the subprotocol: `xai-client-secret.<token>`.
 *   The server half mints it; the API key never reaches the window.
 * - `session.update` sets voice, instructions, turn detection (`null` for
 *   push-to-talk, `server_vad` otherwise), PCM rates, `grok-transcribe` (or no
 *   user transcript arrives) and resumption.
 * - Function calls arrive as `response.function_call_arguments.done`. Every
 *   output of a response is sent before a single `response.create`.
 *
 * Billing (docs.x.ai models page): server_vad sessions are billed for session
 * duration; push-to-talk sessions (turn_detection null) only for audio sent and
 * received. Every client `conversation.item.create` is a billed text input,
 * except `function_call_output`. So in push-to-talk this engine:
 * - sends mic audio only while the key is held (plus a 250 ms pre-roll), never silence;
 * - hangs the socket up after a few idle minutes and redials on the next press,
 *   resuming the conversation server-side (resumption + conversation_id) instead
 *   of re-sending history;
 * - delivers tool results only as `function_call_output`, kept short;
 * - sends app context, greetings and narration through `session.update`
 *   instructions and `response.create` instructions, never as conversation items.
 * The only billed items it sends are the developer's own typed messages (say).
 */

import type { CallActivity, CallPhase, InlineTool, PhonicEvent, ToolCall } from "./protocol"
import { DEFAULT_TOOL_TIMEOUT_MS, MAX_TOOL_TIMEOUT_MS, MIN_TOOL_TIMEOUT_MS } from "./protocol"

export interface GrokStartOptions {
  /** Ephemeral client secret minted by the server half; never the API key. */
  token: string
  /** Minted again for each reconnect. */
  refreshToken?: () => Promise<string>
  model?: string
  systemPrompt?: string
  tools: InlineTool[]
  /** A built-in Grok voice id, such as "eve". */
  voice?: string
  /** "ptt" (default): the caller holds to talk. "vad": the server detects turns. */
  turnMode?: "ptt" | "vad"
  /** Rate of the PCM16 mic frames handed to sendAudio. */
  inputRate?: number
  /** Spoken once, word for word, when the first session of the call goes live. */
  greeting?: string
  /** An xAI conversation id, so a redial within seconds rejoins the same call. */
  resumeConversationId?: string
  /**
   * Kept for the shared call contract, but never sent: a rejoin resumes the
   * conversation server-side, and a re-sent recap would be a billed text item.
   */
  recap?: () => string | Promise<string>
  /** Push-to-talk: hang the socket up after this long idle; the next press redials. 0 = never. Default 3 min. */
  idleHangupMs?: number
  /** A session is capped at 120 minutes by xAI; the engine rolls over to a fresh one a few minutes before. Default 115 min. */
  maxSessionMs?: number
  /** Called whenever the local usage estimate changes (response.done, a typed message, a release, call end). */
  onUsage?: (usage: GrokUsage) => void
  /** Called when the socket is parked after an idle hang-up (true) or redialled (false). */
  onParked?: (parked: boolean) => void
  handlers: {
    onAudio(base64: string): void
    onEvent(event: PhonicEvent): void
    onTool(call: ToolCall): Promise<unknown>
  }
  signal?: AbortSignal
}

/**
 * What this call has cost so far. `source` is "xai" when xAI reported
 * usage.billable_audio_seconds, otherwise "estimate": audio sent plus audio
 * received measured locally (push-to-talk), or connected time (server_vad,
 * which xAI bills by session duration). The dollars are list price.
 */
export interface GrokUsage {
  seconds: number
  source: "xai" | "estimate"
  inputSeconds: number
  outputSeconds: number
  textItems: number
  usd: number
}

export interface GrokHandle {
  sendAudio(base64: string): void
  pttPress(): void
  pttRelease(): void
  holding(): boolean
  say(text: string): void
  announce(text: string): boolean
  /**
   * A finished background result (a job, the coding session) for the caller. Never
   * dropped or rate-limited: held until Grok and the caller are idle (or the
   * parked call redials), then Grok tells him in plain words.
   */
  report(text: string): void
  /** Results not spoken yet, so the window can carry them to the next call. */
  pendingReports(): string[]
  note(text: string): void
  bargeIn(): boolean
  replyId(): number
  mute(muted: boolean): void
  applyVoice(voice: string, speed: number): void
  conversationId(): string | null
  resumeHandle(): string | null
  /** True while the socket is hung up after idle (the next press redials). */
  idleParked(): boolean
  usage(): GrokUsage
  end(): void
}

export const GROK_WS_URL = "wss://api.x.ai/v1/realtime"
export const GROK_DEFAULT_MODEL = "grok-voice-latest"
export const GROK_OUTPUT_RATE = 24_000

const CONNECT_TIMEOUT_MS = 15_000
const RECONNECT_DELAY_MS = 600
const MAX_REJOINS = 10
/** A connection that stayed up this long counts as healthy: the rejoin budget starts over. */
const STABLE_AFTER_MS = 120_000
const DEFAULT_MAX_SESSION_MS = 115 * 60_000
const GROK_AUDIO_RATE_PER_MINUTE = 0.08
const GROK_TEXT_ITEM_USD = 0.004
const REPLY_REQUEST_MAX_MS = 8000
/** About 30 s of 20 ms frames held while the socket is not ready (a redial after an idle hang-up). */
const MAX_PENDING_FRAMES = 1_500
/** Push-to-talk pre-roll: the last 250 ms before the press, so the first word is not clipped. */
const PRE_ROLL_FRAMES = 13
const DEFAULT_IDLE_HANGUP_MS = 180_000
const IDLE_CHECK_MS = 5_000
/** Tool outputs are kept short: they ride in the context of every later turn. */
const MAX_OUTPUT_CHARS = 4_000
/** App notes kept in the session instructions, newest last. */
const MAX_NOTES_CHARS = 3_000
/** Frames sent per append: 5 x 20 ms = 100 ms, as the docs recommend. */
const FRAMES_PER_APPEND = 5
/** A held turn shorter than this is a slip of the finger, not speech. */
const MIN_COMMIT_MS = 100
const SAY_MAX_CHARS = 1_000
const HOLD_MAX_MS = 30_000
/** Results this close together are told in one reply. */
const BATCH_QUIET_MS = 400
const BATCH_MAX_MS = 1_500

const TOOL_ERROR_OUTPUT = "The tool failed. Tell the user it did not work."
const TOOL_TIMEOUT_OUTPUT = "That took too long. Tell the user to try again."

/** The same scheduling as the Gemini engine, so both engines treat tools alike. */
const RESULT_SCHEDULING: Record<string, "WHEN_IDLE" | "SILENT"> = {
  ask_opencode: "WHEN_IDLE",
  spawn_task: "WHEN_IDLE",
  stay_silent: "SILENT",
  remember: "SILENT",
  forget: "SILENT",
}

function log(...parts: unknown[]): void {
  try {
    console.log("[phonic-voice] grok", ...parts)
  } catch {
    // Logging must never break a call.
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined
}

function isWireTool(tool: InlineTool): tool is Extract<InlineTool, { type: "custom_websocket" }> {
  return "tool_schema" in tool
}

function toolName(tool: InlineTool): string {
  return isWireTool(tool) ? tool.tool_schema.function.name : tool.name
}

function clampTimeout(value: number | undefined): number {
  const timeout = value ?? DEFAULT_TOOL_TIMEOUT_MS
  if (!Number.isFinite(timeout)) return DEFAULT_TOOL_TIMEOUT_MS
  return Math.min(MAX_TOOL_TIMEOUT_MS, Math.max(MIN_TOOL_TIMEOUT_MS, timeout))
}

/** Background on Grok: async in the Phonic contract, or one of the scheduled tools. */
export function grokToolMode(tool: InlineTool): "BLOCKING" | "WHEN_IDLE" | "SILENT" {
  const name = toolName(tool)
  const scheduled = RESULT_SCHEDULING[name]
  if (scheduled) return scheduled
  if (isWireTool(tool) && tool.execution_mode === "async") return "WHEN_IDLE"
  return "BLOCKING"
}

/** Drops keys the realtime function schema does not need. */
function cleanSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(cleanSchema)
  const record = asRecord(schema)
  if (!record) return schema
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (key === "strict") continue
    out[key] = cleanSchema(value)
  }
  return out
}

export function toGrokTool(tool: InlineTool): Record<string, unknown> {
  if (isWireTool(tool)) {
    const fn = tool.tool_schema.function
    return { type: "function", name: fn.name, description: fn.description, parameters: cleanSchema(fn.parameters) }
  }
  return { type: "function", name: tool.name, description: tool.description, parameters: cleanSchema(tool.parameters) }
}

export function grokSession(
  options: Pick<GrokStartOptions, "voice" | "systemPrompt" | "tools" | "turnMode" | "inputRate">,
  notes: readonly string[] = [],
): Record<string, unknown> {
  return {
    voice: options.voice || "eve",
    instructions: grokInstructions(options.systemPrompt, notes),
    turn_detection: options.turnMode === "vad" ? { type: "server_vad" } : null,
    audio: {
      input: {
        format: { type: "audio/pcm", rate: options.inputRate ?? 16_000 },
        transcription: { model: "grok-transcribe" },
      },
      output: { format: { type: "audio/pcm", rate: GROK_OUTPUT_RATE } },
    },
    resumption: { enabled: true },
    tools: options.tools.map(toGrokTool),
  }
}

/** Decodes base64 into bytes without Buffer (the window has none). */
function fromBase64(text: string): Uint8Array {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function toBase64(bytes: Uint8Array): string {
  let binary = ""
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

export function isAuthClose(code: number, reason: string): boolean {
  return code === 1008 || /api key|unauthori[sz]ed|unauthenticated|forbidden|invalid (key|token)|permission|denied/i.test(reason)
}

/** xAI's limit on live voice sessions at once (per team) was reached. */
export function isBusyClose(code: number, reason: string): boolean {
  return code === 1013 || code === 4429 || /concurrent|too many (sessions|connections)|session limit|max(imum)? (number of )?(sessions|connections)|capacity|active sessions/i.test(reason)
}

export function isQuotaClose(reason: string): boolean {
  return /quota|rate limit|exhausted|billing|credits?|insufficient/i.test(reason)
}

export function describeGrokClose(code: number, reason: string): string {
  const why = reason ? ` xAI said: ${reason.slice(0, 160)}` : ""
  if (isBusyClose(code, reason)) return `xAI's limit on live voice sessions for this team is reached (10 at once). End another Grok call, then try again.${why}`
  if (isQuotaClose(reason)) return `Grok Voice is out of quota or credit for this key (${code}).${why}`
  if (isAuthClose(code, reason)) return `xAI refused the session token (${code}). Check the xAI API key, then try again.${why}`
  return `The Grok Voice connection closed (${code}) and could not be restored.${why}`
}

type PendingCall = { id: string; name: string; mode: "BLOCKING" | "WHEN_IDLE" | "SILENT"; done: boolean }

/** The session instructions: the system prompt plus the newest app notes. */
export function grokInstructions(systemPrompt: string | undefined, notes: readonly string[]): string {
  const base = systemPrompt ?? ""
  if (notes.length === 0) return base
  let budget = MAX_NOTES_CHARS
  const kept: string[] = []
  for (let i = notes.length - 1; i >= 0; i -= 1) {
    if (notes[i].length + 1 > budget) break
    budget -= notes[i].length + 1
    kept.unshift(notes[i])
  }
  return `${base}\n\nNotes from the app (context only; the developer did not say these):\n${kept.join("\n")}`
}

export function startGrok(options: GrokStartOptions): GrokHandle {
  const { refreshToken, model, handlers, signal } = options
  const idleHangupMs = options.idleHangupMs ?? DEFAULT_IDLE_HANGUP_MS
  const turnMode = options.turnMode === "vad" ? "vad" : "ptt"
  const toolInfo = new Map<string, { timeoutMs: number; mode: "BLOCKING" | "WHEN_IDLE" | "SILENT" }>()
  for (const tool of options.tools) {
    const timeout = isWireTool(tool) ? tool.tool_call_output_timeout_ms : tool.timeoutMs
    toolInfo.set(toolName(tool), { timeoutMs: clampTimeout(timeout), mode: grokToolMode(tool) })
  }

  let socket: WebSocket | null = null
  let currentToken = options.token
  let phase: CallPhase = "idle"
  let activity: CallActivity = "quiet"
  let ended = false
  let ready = false
  let everLive = false
  let greeted = false
  let rejoins = 0
  let dialGen = 0
  let rejoinStartedAt = 0
  let connectStartedAt = 0
  const callStartedAt = Date.now()
  let connectTimer: ReturnType<typeof setTimeout> | null = null
  let muted = false
  let conversationId: string | null = options.resumeConversationId ?? null
  let holding = false
  let heldMs = 0
  const frameMs = 20
  let batch: Uint8Array[] = []
  const pending: string[] = []
  /** The response the server is generating now, if any. */
  let activeResponse: string | null = null
  /** Responses cancelled locally: their remaining audio is dropped. */
  const cancelled = new Set<string>()
  let replySeq = 0
  let replyStarted = false
  let assistantText = ""
  let userText = ""
  let lastUserAt = 0
  let awaitingReply = false
  /** When the client last asked for a response the server has not started yet; busy until then (8 s cap). */
  let replyRequestedAt = 0
  let firstAudioLogged = false
  const seenCalls = new Set<string>()
  /** Calls of the current response; a single response.create follows once all are answered. */
  let responseCalls: PendingCall[] = []
  let responseDone = false
  /** A tool answer waited for the caller to release push-to-talk. */
  let deferredReply = false
  /** Push-to-talk: the last frames before a press. */
  const preRoll: string[] = []
  /** Hung up after idle; the next press redials and resumes. */
  let parked = false
  const maxSessionMs = options.maxSessionMs ?? DEFAULT_MAX_SESSION_MS
  const inputRate = options.inputRate ?? 16_000
  /** Local usage measurement. */
  let inputSeconds = 0
  let outputSeconds = 0
  let textItems = 0
  let connectedMs = 0
  let liveSince = 0
  /** Every frame of the push-to-talk turn in progress (pre-roll + held), kept until the reply starts, so a drop mid-turn loses nothing. */
  let turnFrames: string[] = []
  /** The commit + response.create for turnFrames went out on a live socket. */
  let turnCommitSent = false
  let lastBusyAt = Date.now()
  let idleTimer: ReturnType<typeof setInterval> | null = null
  /** Tool calls not answered yet (background ones included). */
  let outstanding = 0
  /** App notes, carried in the session instructions (never as billed items). */
  const notes: string[] = []
  /** The newest usage.billable_audio_seconds (a running total for the connection). */
  let billableSeconds = 0
  /** Billable seconds from connections before this one, so the total survives redials. */
  let billableCarried = 0
  /** Outputs waiting for a live socket. */
  const queued: Record<string, unknown>[] = []
  /** WHEN_IDLE tool outputs and spoken lines waiting for Grok and the caller to be idle. */
  const idleQueue: { kind: "result" | "announce" | "report"; text: string; at: number; callId?: string }[] = []
  /** User transcript finals already shown for the turn in progress: later ones rewrite that line. */
  let userFinalShown = false
  /** A fresh call that asked to resume an old conversation retries once without it. */
  let resumeFallbackUsed = false

  function emit(event: PhonicEvent): void {
    try {
      handlers.onEvent(event)
    } catch {
      // A window handler that throws must not kill the socket.
    }
  }

  function setPhase(next: CallPhase): void {
    if (phase === next) return
    phase = next
    emit({ type: "phase", phase: next })
  }

  function setActivity(next: CallActivity): void {
    if (activity === next) return
    activity = next
    emit({ type: "activity", activity: next })
  }

  function usage(): GrokUsage {
    const reported = billableCarried + billableSeconds
    const live = liveSince > 0 ? Date.now() - liveSince : 0
    const sessionSeconds = (connectedMs + live) / 1000
    const audioEstimate = inputSeconds + outputSeconds
    const estimate = turnMode === "vad" ? Math.max(sessionSeconds, audioEstimate) : audioEstimate
    const seconds = reported > 0 ? reported : estimate
    const round = (n: number) => Number(n.toFixed(2))
    return {
      seconds: round(seconds),
      source: reported > 0 ? "xai" : "estimate",
      inputSeconds: round(inputSeconds),
      outputSeconds: round(outputSeconds),
      textItems,
      usd: Number(((seconds / 60) * GROK_AUDIO_RATE_PER_MINUTE + textItems * GROK_TEXT_ITEM_USD).toFixed(4)),
    }
  }

  function reportUsage(): void {
    if (!options.onUsage) return
    try {
      options.onUsage(usage())
    } catch {
      // A window handler must not break the call.
    }
  }

  function send(message: Record<string, unknown>): boolean {
    if (!socket || !ready || socket.readyState !== 1) return false
    try {
      socket.send(JSON.stringify(message))
      if (message.type === "response.create") replyRequestedAt = Date.now()
      return true
    } catch {
      return false
    }
  }

  /** Sends now, or keeps it for the next live session (tool outputs must not be lost). */
  function sendOrQueue(message: Record<string, unknown>): void {
    if (!send(message)) queued.push(message)
  }

  function busy(): boolean {
    if (replyRequestedAt > 0 && Date.now() - replyRequestedAt > REPLY_REQUEST_MAX_MS) replyRequestedAt = 0
    return activeResponse !== null || replyRequestedAt > 0 || holding || activity === "user" || responseCalls.some((c) => !c.done && c.mode === "BLOCKING")
  }

  /**
   * Background results that land close together (three spawn_task starts, three jobs
   * finishing in one poll) go out in one reply instead of one near-identical reply each.
   * Waits up to BATCH_QUIET_MS after the latest one, never more than BATCH_MAX_MS.
   */
  let batchTimer: ReturnType<typeof setTimeout> | undefined
  let batchSince = 0
  function flushIdleSoon(): void {
    if (ended) return
    const now = Date.now()
    if (batchTimer === undefined) batchSince = now
    else clearTimeout(batchTimer)
    const wait = Math.max(0, Math.min(BATCH_QUIET_MS, batchSince + BATCH_MAX_MS - now))
    batchTimer = setTimeout(() => {
      batchTimer = undefined
      flushIdle()
    }, wait)
  }

  function flushIdle(): void {
    if (ended || !ready || busy() || idleQueue.length === 0) return
    const now = Date.now()
    const items = idleQueue.splice(0, idleQueue.length).filter((item) => item.kind !== "announce" || now - item.at <= HOLD_MAX_MS)
    let respond = false
    let line = ""
    const reports: string[] = []
    for (const item of items) {
      if (item.kind === "announce") {
        line = item.text
        continue
      }
      if (item.kind === "report") {
        reports.push(item.text)
        continue
      }
      // A background result goes back as the call's own output: free, and the model knows which call it answers.
      send({ type: "conversation.item.create", item: { type: "function_call_output", call_id: item.callId, output: item.text } })
      outstanding = Math.max(0, outstanding - 1)
      respond = true
    }
    if (reports.length > 0) {
      // Results ride in the instructions (free, not a billed item) and in the notes, so later turns know them.
      for (const text of reports) addNote(`Background result (already told to him): ${text}`)
      // One response covers both: the outputs are already in the conversation.
      reportLine(reports)
    } else if (respond) send({ type: "response.create" })
    else if (line) speakLine(line)
    lastBusyAt = Date.now()
  }

  /** One reply that tells the caller what finished, in plain words. */
  function reportLine(reports: string[]): void {
    const body = reports
      .map((text, i) => `${reports.length > 1 ? `${i + 1}. ` : ""}${text.slice(0, 1_500).replace(/"/g, "'")}`)
      .join("\n")
    send({
      type: "response.create",
      response: {
        instructions: `${grokInstructions(options.systemPrompt, notes)}\n\nFor this one reply only: ${reports.length > 1 ? "background jobs you started have" : "a background job you started has"} finished. Tell him straight away what came back, in plain, simple, short words: one or two sentences per result, no file paths or code unless he asked for them. Do not ask permission to report. Results:\n${body}`,
      },
    })
    replyRequestedAt = Date.now()
  }

  /**
   * Speaks an app line (greeting, "the job finished") through one response
   * whose instructions carry it: no billed conversation item. The override
   * replaces the session prompt for that one response, so the prompt goes with it.
   */
  function speakLine(text: string): void {
    const quoted = text.slice(0, SAY_MAX_CHARS).replace(/"/g, "'")
    send({
      type: "response.create",
      response: {
        instructions: `${grokInstructions(options.systemPrompt, notes)}\n\nFor this one reply only: say exactly "${quoted}" and nothing else.`,
      },
    })
  }

  function finishAssistant(): void {
    if (assistantText) emit({ type: "transcript", transcript: { role: "assistant", text: assistantText, final: true } })
    assistantText = ""
  }

  function cancelActive(): boolean {
    if (!activeResponse || cancelled.has(activeResponse)) return false
    cancelled.add(activeResponse)
    // In server_vad the server interrupts on its own (docs); response.cancel is for manual mode.
    if (turnMode === "ptt") send({ type: "response.cancel" })
    finishAssistant()
    log("barge-in: cancelled the reply")
    return true
  }

  function maybeContinue(): void {
    // Every call of the response answered and the response itself finished.
    if (!responseDone || responseCalls.length === 0) return
    if (responseCalls.some((c) => !c.done)) return
    const needsReply = responseCalls.some((c) => c.mode === "BLOCKING")
    responseCalls = []
    responseDone = false
    // The caller is mid-turn (holding push-to-talk): the outputs are in the
    // conversation already, and the turn's own response.create on release covers them.
    if (needsReply && holding) deferredReply = true
    else if (needsReply) sendOrQueue({ type: "response.create" })
    flushIdle()
  }

  function runWithTimeout(call: ToolCall, timeoutMs: number): Promise<{ output: unknown; timedOut: boolean }> {
    return new Promise((resolve) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        log("tool timed out:", call.name, "after", timeoutMs, "ms")
        resolve({ output: TOOL_TIMEOUT_OUTPUT, timedOut: true })
      }, timeoutMs)
      Promise.resolve()
        .then(() => handlers.onTool(call))
        .then(
          (output) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve({ output, timedOut: false })
          },
          () => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve({ output: TOOL_ERROR_OUTPUT, timedOut: false })
          },
        )
    })
  }

  function outputText(output: unknown): string {
    let text: string
    if (typeof output === "string") text = output
    else {
      try {
        text = JSON.stringify(output ?? null)
      } catch {
        return TOOL_ERROR_OUTPUT
      }
    }
    return text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)} [cut to ${MAX_OUTPUT_CHARS} characters]` : text
  }

  function handleFunctionCall(event: Record<string, unknown>): void {
    const id = typeof event.call_id === "string" ? event.call_id : ""
    const name = typeof event.name === "string" ? event.name : ""
    if (!id || !name) return
    const responseId = typeof event.response_id === "string" ? event.response_id : activeResponse
    if (responseId && cancelled.has(responseId)) {
      // Never run it, but answer it, so the conversation holds no unanswered call.
      log("tool call from a cancelled reply not run:", name)
      if (!seenCalls.has(id)) {
        seenCalls.add(id)
        sendOrQueue({
          type: "conversation.item.create",
          item: { type: "function_call_output", call_id: id, output: JSON.stringify({ status: "cancelled", note: "The developer interrupted before this ran. Do not assume it ran." }) },
        })
      }
      return
    }
    if (seenCalls.has(id)) {
      log("duplicate tool call ignored:", name)
      return
    }
    seenCalls.add(id)
    let parameters: Record<string, unknown> = {}
    try {
      parameters = asRecord(JSON.parse(typeof event.arguments === "string" ? event.arguments : "{}")) ?? {}
    } catch {
      parameters = {}
    }
    const info = toolInfo.get(name) ?? { timeoutMs: DEFAULT_TOOL_TIMEOUT_MS, mode: "BLOCKING" as const }
    const entry: PendingCall = { id, name, mode: info.mode, done: false }
    responseCalls.push(entry)
    log("tool_call", name)
    const call: ToolCall = { id, name, parameters }
    emit({ type: "tool", call })
    setActivity("thinking")
    const answer = (output: unknown) =>
      sendOrQueue({ type: "conversation.item.create", item: { type: "function_call_output", call_id: id, output: outputText(output) } })

    outstanding += 1
    if (info.mode === "WHEN_IDLE") {
      // The conversation carries on; the output (free) goes back once the work
      // is done and Grok and the caller are both idle, followed by one reply.
      entry.done = true
      maybeContinue()
      void runWithTimeout(call, info.timeoutMs).then(({ output }) => {
        if (ended) return
        idleQueue.push({ kind: "result", text: outputText(output), at: Date.now(), callId: id })
        flushIdleSoon()
      })
      return
    }
    void runWithTimeout(call, info.timeoutMs).then(({ output }) => {
      if (ended) return
      answer(output)
      outstanding = Math.max(0, outstanding - 1)
      lastBusyAt = Date.now()
      entry.done = true
      maybeContinue()
    })
  }

  function handleMessage(text: string): void {
    let event: Record<string, unknown>
    try {
      event = JSON.parse(text) as Record<string, unknown>
    } catch {
      return
    }
    const type = typeof event.type === "string" ? event.type : ""
    switch (type) {
      case "conversation.created": {
        const conversation = asRecord(event.conversation)
        if (conversation && typeof conversation.id === "string") conversationId = conversation.id
        return
      }
      case "session.updated": {
        if (ready) return
        ready = true
        if (connectTimer) {
          clearTimeout(connectTimer)
          connectTimer = null
        }
        const wasLive = everLive
        everLive = true
        liveSince = Date.now()
        if (rejoinStartedAt > 0) {
          log("rejoin done in", Date.now() - rejoinStartedAt, "ms; resending", pending.length, "mic frames and", queued.length, "queued messages")
          rejoinStartedAt = 0
        } else {
          log("setup complete in", Date.now() - connectStartedAt, "ms")
        }
        setPhase("live")
        // Held mic audio first, so a commit queued while connecting covers it.
        if (wasLive && turnMode === "ptt" && turnFrames.length > 0) {
          // The socket dropped mid-turn: the new session has none of it. Replay the whole turn.
          pending.length = 0
          batch = []
          send({ type: "input_audio_buffer.clear" })
          for (const frame of turnFrames) pushFrame(frame)
          flushBatch()
          if (!holding && turnCommitSent) queued.push({ type: "input_audio_buffer.commit" }, { type: "response.create" })
          log("replayed the turn in progress:", turnFrames.length, "frames")
        } else {
          for (const frame of pending.splice(0, pending.length)) pushFrame(frame)
          flushBatch()
        }
        for (const message of queued.splice(0, queued.length)) send(message)
        // A rejoin resumes server-side (resumption + conversation_id): history is
        // replayed by xAI, so nothing is re-sent (re-sent text would be billed).
        if (wasLive) log("resumed", conversationId ? "the conversation" : "without a conversation id")
        if (!greeted && (!options.resumeConversationId || resumeFallbackUsed) && options.greeting && !holding) {
          greeted = true
          speakLine(options.greeting)
        }
        greeted = true
        lastBusyAt = Date.now()
        flushIdle()
        return
      }
      case "response.created": {
        const response = asRecord(event.response)
        activeResponse = response && typeof response.id === "string" ? response.id : "response"
        replyRequestedAt = 0
        // The server has the turn: nothing to replay after a drop.
        if (!holding) {
          turnFrames = []
          turnCommitSent = false
        }
        replyStarted = false
        responseCalls = responseCalls.filter((c) => !c.done)
        responseDone = false
        if (activity !== "user") setActivity("thinking")
        return
      }
      case "response.output_audio.delta":
      case "response.audio.delta": {
        const responseId = typeof event.response_id === "string" ? event.response_id : activeResponse
        const delta = typeof event.delta === "string" ? event.delta : ""
        // Counted even when dropped: xAI generated (and bills) it.
        if (delta) outputSeconds += Math.max(0, Math.floor((delta.length * 3) / 4) - (delta.endsWith("==") ? 2 : delta.endsWith("=") ? 1 : 0)) / (2 * GROK_OUTPUT_RATE)
        if (responseId && cancelled.has(responseId)) return
        if (!delta) return
        if (!replyStarted) {
          replyStarted = true
          replySeq += 1
        }
        if (!firstAudioLogged) {
          firstAudioLogged = true
          log("first audio of the call", Date.now() - callStartedAt, "ms after start")
        }
        if (awaitingReply) {
          awaitingReply = false
          if (lastUserAt > 0) log("time to first audio", Date.now() - lastUserAt, "ms after the caller's last words")
        }
        setActivity("speaking")
        try {
          handlers.onAudio(delta)
        } catch {
          // A player rejection must not kill the socket.
        }
        return
      }
      case "response.output_audio_transcript.delta":
      case "response.audio_transcript.delta": {
        const responseId = typeof event.response_id === "string" ? event.response_id : activeResponse
        if (responseId && cancelled.has(responseId)) return
        if (typeof event.delta === "string" && event.delta) {
          assistantText += event.delta
          emit({ type: "transcript", transcript: { role: "assistant", text: assistantText, final: false } })
        }
        return
      }
      case "response.output_audio_transcript.done":
      case "response.audio_transcript.done": {
        const responseId = typeof event.response_id === "string" ? event.response_id : activeResponse
        if (responseId && cancelled.has(responseId)) {
          assistantText = ""
          return
        }
        if (typeof event.transcript === "string" && event.transcript) assistantText = event.transcript
        finishAssistant()
        return
      }
      case "response.function_call_arguments.done":
        handleFunctionCall(event)
        return
      case "response.done": {
        const response = asRecord(event.response)
        const usage = asRecord(response?.usage) ?? asRecord(event.usage)
        const seconds = usage && typeof usage.billable_audio_seconds === "number" ? usage.billable_audio_seconds : undefined
        // A running total for the connection: track increases only.
        if (seconds !== undefined && seconds > billableSeconds) {
          billableSeconds = seconds
          log("billable audio seconds total:", Number((billableCarried + billableSeconds).toFixed(2)))
        }
        lastBusyAt = Date.now()
        reportUsage()
        const id = response && typeof response.id === "string" ? response.id : activeResponse
        // Cancelled ids are kept (bounded): the server may still send stale audio after done.
        if (cancelled.size > 64) cancelled.delete(cancelled.values().next().value as string)
        if (!id || id === activeResponse) activeResponse = null
        finishAssistant()
        responseDone = true
        if (responseCalls.length === 0) {
          responseDone = false
          if (!holding && activity !== "user") setActivity("quiet")
        }
        maybeContinue()
        flushIdle()
        return
      }
      case "input_audio_buffer.speech_started": {
        userFinalShown = false
        // Server VAD heard the caller: barge-in.
        cancelActive()
        setActivity("user")
        return
      }
      case "input_audio_buffer.speech_stopped": {
        lastUserAt = Date.now()
        awaitingReply = true
        setActivity("thinking")
        return
      }
      case "input_audio_buffer.committed":
        userText = ""
        return
      case "conversation.item.input_audio_transcription.updated": {
        // Cumulative, not a delta.
        const transcript = typeof event.transcript === "string" ? event.transcript : typeof event.delta === "string" ? event.delta : ""
        if (transcript) {
          userText = transcript
          emit({ type: "transcript", transcript: { role: "user", text: userText, final: false } })
        }
        return
      }
      case "conversation.item.input_audio_transcription.completed": {
        // xAI can send several cumulative "completed" transcripts for one turn: each later one
        // rewrites the line it grew out of instead of adding the sentence again.
        const transcript = typeof event.transcript === "string" ? event.transcript : userText
        if (transcript) {
          emit({ type: "transcript", transcript: { role: "user", text: transcript, final: true, ...(userFinalShown ? { replace: true } : {}) } })
          userFinalShown = true
        }
        userText = ""
        return
      }
      case "error": {
        replyRequestedAt = 0
        const error = asRecord(event.error) ?? event
        const message = typeof error.message === "string" ? error.message : "unknown"
        log("server error:", typeof error.code === "string" ? error.code : typeof error.type === "string" ? error.type : "", message.slice(0, 200))
        if (isBusyClose(0, `${typeof error.code === "string" ? error.code : ""} ${message}`)) {
          emit({ type: "failure", failure: { kind: "grok_busy", message: describeGrokClose(0, message) } })
          shutdown()
          setPhase("failed")
          return
        }
        if (isQuotaClose(message) || /unauthori[sz]ed|invalid (api )?key/i.test(message)) {
          emit({ type: "failure", failure: { kind: isQuotaClose(message) ? "grok_quota" : "grok_auth", message: describeGrokClose(0, message) } })
          shutdown()
          setPhase("failed")
        }
        return
      }
      default:
        return
    }
  }

  function connect(): void {
    if (ended) return
    connectStartedAt = Date.now()
    const query = `?model=${encodeURIComponent(model || GROK_DEFAULT_MODEL)}${conversationId ? `&conversation_id=${encodeURIComponent(conversationId)}` : ""}`
    let next: WebSocket
    try {
      next = new WebSocket(GROK_WS_URL + query, [`xai-client-secret.${currentToken}`])
    } catch {
      emit({ type: "failure", failure: { kind: "grok_connect", message: "Could not open the Grok Voice connection." } })
      setPhase("failed")
      return
    }
    socket = next
    ready = false
    replyRequestedAt = 0
    log("engine: grok, model:", model || GROK_DEFAULT_MODEL, conversationId ? "(resuming)" : "(new session)")

    next.addEventListener("open", () => {
      if (socket !== next || ended) return
      try {
        next.send(JSON.stringify({ type: "session.update", session: grokSession({ ...options, turnMode }, notes) }))
      } catch {
        // The close handler deals with a dead socket.
      }
    })

    next.addEventListener("message", (event: MessageEvent) => {
      if (socket !== next || ended) return
      const data = event.data
      if (typeof data === "string") handleMessage(data)
      else if (data instanceof ArrayBuffer) handleMessage(new TextDecoder().decode(data))
    })

    next.addEventListener("close", (event: CloseEvent) => {
      if (socket !== next) return
      log("socket closed, code:", event.code, "reason:", event.reason || "(none)", "after", Date.now() - callStartedAt, "ms")
      socket = null
      ready = false
      replyRequestedAt = 0
      if (liveSince > 0) connectedMs += Date.now() - liveSince
      liveSince = 0
      if (connectTimer) {
        clearTimeout(connectTimer)
        connectTimer = null
      }
      activeResponse = null
      billableCarried += billableSeconds
      billableSeconds = 0
      if (ended || parked) return
      const reason = event.reason || ""
      if (isBusyClose(event.code, reason)) {
        emit({ type: "failure", failure: { kind: "grok_busy", message: describeGrokClose(event.code, reason) } })
        setPhase("failed")
        return
      }
      if (isQuotaClose(reason) || isAuthClose(event.code, reason)) {
        emit({ type: "failure", failure: { kind: isQuotaClose(reason) ? "grok_quota" : "grok_auth", message: describeGrokClose(event.code, reason) } })
        setPhase("failed")
        return
      }
      // A new call that tried to resume an old conversation: that history may have expired
      // (xAI keeps it 30 minutes). Start fresh once; the prompt still carries the summary.
      if (!everLive && !resumeFallbackUsed && options.resumeConversationId && conversationId === options.resumeConversationId) {
        resumeFallbackUsed = true
        conversationId = null
        log("resume failed before the session opened; starting a fresh conversation")
        connect()
        return
      }
      // Never live: the token, the setup or the network is wrong; retrying ten times only hides it.
      if (!everLive) {
        emit({ type: "failure", failure: { kind: "grok_connect", message: describeGrokClose(event.code, reason) } })
        setPhase("failed")
        return
      }
      if (rejoins < MAX_REJOINS && refreshToken !== undefined) {
        rejoins += 1
        rejoinStartedAt = Date.now()
        const gen = ++dialGen
        log("rejoin start after close", event.code, "attempt", rejoins)
        setPhase("reconnecting")
        setTimeout(() => {
          if (ended || gen !== dialGen) return
          void (async () => {
            try {
              const fresh = await refreshToken()
              if (typeof fresh === "string" && fresh) currentToken = fresh
            } catch {
              // Try with the old token; the close handler deals with a refusal.
            }
            if (ended || gen !== dialGen) return
            connect()
          })()
        }, RECONNECT_DELAY_MS)
        return
      }
      emit({ type: "failure", failure: { kind: everLive ? "connection_closed" : "grok_connect", message: describeGrokClose(event.code, reason) } })
      setPhase("failed")
    })

    next.addEventListener("error", () => {
      // A close event follows, where recovery is handled.
    })

    connectTimer = setTimeout(() => {
      connectTimer = null
      if (socket !== next || ended || ready) return
      try {
        next.close()
      } catch {
        // Nothing to close.
      }
    }, CONNECT_TIMEOUT_MS)
  }

  function flushBatch(): void {
    if (batch.length === 0) return
    let size = 0
    for (const part of batch) size += part.length
    const joined = new Uint8Array(size)
    let offset = 0
    for (const part of batch) {
      joined.set(part, offset)
      offset += part.length
    }
    batch = []
    if (send({ type: "input_audio_buffer.append", audio: toBase64(joined) })) inputSeconds += joined.length / (2 * inputRate)
  }

  function pushFrame(base64: string): void {
    try {
      batch.push(fromBase64(base64))
    } catch {
      return
    }
    if (holding) heldMs += frameMs
    if (batch.length >= FRAMES_PER_APPEND) flushBatch()
  }

  function sendAudio(base64: string): void {
    if (ended || muted || !base64) return
    if (turnMode === "ptt" && !holding) {
      // Kept locally only, never sent: the 250 ms before a press.
      preRoll.push(base64)
      if (preRoll.length > PRE_ROLL_FRAMES) preRoll.shift()
      return
    }
    if (turnMode === "ptt") {
      turnFrames.push(base64)
      if (turnFrames.length > MAX_PENDING_FRAMES) turnFrames.shift()
    }
    if (!ready) {
      if (pending.length >= MAX_PENDING_FRAMES) pending.shift()
      pending.push(base64)
      if (holding) heldMs += frameMs
      return
    }
    pushFrame(base64)
  }

  function bargeIn(): boolean {
    if (ended) return false
    const acted = cancelActive()
    if (acted) setActivity("user")
    return acted
  }

  function pttPress(): void {
    if (ended || muted || turnMode !== "ptt" || holding) return
    holding = true
    userFinalShown = false
    heldMs = 0
    batch = []
    pending.length = 0
    turnFrames = []
    turnCommitSent = false
    lastBusyAt = Date.now()
    if (parked) wake()
    cancelActive()
    send({ type: "input_audio_buffer.clear" })
    const roll = preRoll.splice(0, preRoll.length)
    turnFrames.push(...roll)
    for (const frame of roll) {
      if (ready) pushFrame(frame)
      else {
        pending.push(frame)
        heldMs += frameMs
      }
    }
    setActivity("user")
  }

  /** Redials after an idle hang-up; the conversation resumes server-side. */
  function wake(): void {
    if (!parked || ended) return
    parked = false
    notifyParked(false)
    rejoinStartedAt = Date.now()
    const gen = ++dialGen
    log("redial after idle hang-up")
    void (async () => {
      if (refreshToken) {
        try {
          const fresh = await refreshToken()
          if (typeof fresh === "string" && fresh) currentToken = fresh
        } catch {
          // Try the old token; the close handler reports a refusal.
        }
      }
      if (ended || gen !== dialGen) return
      connect()
    })()
  }

  function notifyParked(value: boolean): void {
    if (!options.onParked) return
    try {
      options.onParked(value)
    } catch {
      // A window handler must not break the call.
    }
  }

  /** Closes the live socket without ending the call; accounts the connected time. */
  function dropSocket(code: number, reason: string): void {
    const old = socket
    socket = null
    ready = false
    replyRequestedAt = 0
    if (liveSince > 0) connectedMs += Date.now() - liveSince
    liveSince = 0
    if (old) {
      try {
        old.close(code, reason)
      } catch {
        // Already closed.
      }
    }
    billableCarried += billableSeconds
    billableSeconds = 0
  }

  /**
   * xAI caps a session at 120 minutes. A few minutes before, when nothing is
   * happening, the call rolls over to a fresh session that resumes the same
   * conversation; very close to the cap it does so even when busy.
   */
  function checkSession(): void {
    if (ended || parked || !ready || liveSince === 0) return
    const age = Date.now() - liveSince
    if (rejoins > 0 && age > STABLE_AFTER_MS) rejoins = 0
    const soon = maxSessionMs - Math.min(180_000, maxSessionMs * 0.1)
    const now = maxSessionMs - Math.min(30_000, maxSessionMs * 0.05)
    if (age < soon || (age < now && busy())) return
    log("session rollover after", age, "ms (xAI sessions end at 120 minutes); resuming the conversation")
    parked = true
    dropSocket(1000, "rollover")
    wake()
  }

  function tick(): void {
    checkIdle()
    checkSession()
  }

  function checkIdle(): void {
    if (ended || parked || turnMode !== "ptt" || idleHangupMs <= 0) return
    if (!ready || busy() || outstanding > 0 || idleQueue.length > 0 || deferredReply || queued.length > 0) return
    const idleFor = Date.now() - lastBusyAt
    if (idleFor < idleHangupMs) return
    parked = true
    log("idle hang-up after", idleFor, "ms idle; the next press redials and resumes")
    dropSocket(1000, "idle")
    notifyParked(true)
  }

  function pttRelease(): void {
    if (!holding) return
    holding = false
    lastBusyAt = Date.now()
    if (!ready) {
      // Still connecting: the held frames go out once live; commit then.
      queued.push({ type: "input_audio_buffer.commit" }, { type: "response.create" })
      lastUserAt = Date.now()
      awaitingReply = true
      setActivity("thinking")
      return
    }
    flushBatch()
    if (heldMs < MIN_COMMIT_MS) {
      turnFrames = []
      send({ type: "input_audio_buffer.clear" })
      if (deferredReply) {
        deferredReply = false
        send({ type: "response.create" })
        setActivity("thinking")
        return
      }
      setActivity("quiet")
      flushIdle()
      return
    }
    deferredReply = false
    send({ type: "input_audio_buffer.commit" })
    send({ type: "response.create" })
    turnCommitSent = true
    reportUsage()
    lastUserAt = Date.now()
    awaitingReply = true
    setActivity("thinking")
  }

  function say(text: string): void {
    const line = text.trim().slice(0, 4000)
    if (!line || ended) return
    lastBusyAt = Date.now()
    if (parked) wake()
    cancelActive()
    sendOrQueue({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: line }] } })
    sendOrQueue({ type: "response.create" })
    textItems += 1
    reportUsage()
    lastUserAt = Date.now()
    awaitingReply = true
  }

  function announce(text: string): boolean {
    const line = text.trim()
    if (!line || ended) return false
    // Parked (hung up while idle): not worth a redial; the line is dropped.
    if (parked) return false
    if (!ready || busy()) {
      idleQueue.push({ kind: "announce", text: line, at: Date.now() })
      return true
    }
    speakLine(line)
    return true
  }

  function note(text: string): void {
    const line = text.trim().slice(0, 4000)
    if (!line || ended) return
    addNote(line)
  }

  function addNote(line: string): void {
    // Context goes into the session instructions (free), not a billed item.
    notes.push(line.slice(0, 1_000))
    if (notes.length > 40) notes.shift()
    send({ type: "session.update", session: { instructions: grokInstructions(options.systemPrompt, notes) } })
  }

  function report(text: string): void {
    const line = text.trim()
    if (!line || ended) return
    idleQueue.push({ kind: "report", text: line, at: Date.now() })
    log("background result queued for the caller")
    // Hung up while idle: redial so the result is told now, the way a person would call back.
    if (parked) {
      wake()
      return
    }
    flushIdleSoon()
  }

  function pendingReports(): string[] {
    return idleQueue.filter((item) => item.kind === "report").map((item) => item.text)
  }

  function shutdown(): void {
    ended = true
    dialGen += 1
    if (idleTimer) {
      clearInterval(idleTimer)
      idleTimer = null
    }
    if (connectTimer) {
      clearTimeout(connectTimer)
      connectTimer = null
    }
    const old = socket
    socket = null
    ready = false
    replyRequestedAt = 0
    if (old) {
      try {
        old.close(1000, "call ended")
      } catch {
        // Already closed.
      }
    }
  }

  function end(): void {
    if (ended) return
    setPhase("ending")
    log("call ended after", Date.now() - callStartedAt, "ms with", rejoins, "rejoins; billable audio seconds total:", Number((billableCarried + billableSeconds).toFixed(2)))
    if (liveSince > 0) connectedMs += Date.now() - liveSince
    liveSince = 0
    shutdown()
    reportUsage()
    {
      const u = usage()
      log("usage", u.source === "xai" ? "(reported by xAI)" : "(local estimate; xAI did not report billable seconds)", "audio seconds:", u.seconds, "in:", u.inputSeconds, "out:", u.outputSeconds, "text items:", u.textItems, "approx $", u.usd)
    }
    setActivity("quiet")
    setPhase("idle")
  }

  setPhase("connecting")
  if (!options.token) {
    // No client secret means no key on the server: fail at once, open nothing.
    emit({ type: "failure", failure: { kind: "grok_auth", message: "No xAI API key is set. Set XAI_API_KEY, or add one with `opencode auth login` for xAI." } })
    ended = true
    setPhase("failed")
  } else {
    connect()
    idleTimer = setInterval(tick, IDLE_CHECK_MS)
  }
  if (signal !== undefined) {
    if (signal.aborted) end()
    else signal.addEventListener("abort", end, { once: true })
  }

  return {
    sendAudio,
    pttPress,
    pttRelease,
    holding: () => holding,
    say,
    announce,
    report,
    pendingReports,
    note,
    bargeIn,
    replyId: () => replySeq,
    mute: (value: boolean) => {
      muted = value
      if (value && holding) {
        // Muting while the key is held cancels that turn: nothing is sent, no reply is asked for.
        holding = false
        heldMs = 0
        batch = []
        pending.length = 0
        turnFrames = []
        turnCommitSent = false
        const at = queued.findIndex((m) => m.type === "input_audio_buffer.commit")
        if (at >= 0) queued.splice(at, queued[at + 1]?.type === "response.create" ? 2 : 1)
        send({ type: "input_audio_buffer.clear" })
        setActivity("quiet")
        log("muted while holding: the turn was dropped")
        flushIdle()
      }
    },
    applyVoice: () => {
      // The voice is chosen at session start; the next call picks up a change.
    },
    conversationId: () => conversationId,
    resumeHandle: () => null,
    idleParked: () => parked,
    usage,
    end,
  }
}
