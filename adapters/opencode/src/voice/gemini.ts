/**
 * Phonic Voice — Gemini 4 Live engine.
 *
 * Same contract as `phonic.ts`, so the window does not care which one is
 * running: it feeds microphone frames in, gets audio chunks and events out, and
 * hands back tool results.
 *
 * Protocol notes that cost time to find:
 * - Ephemeral tokens are single use. Reusing one closes the socket with 1011
 *   "Token has been used too many times", so every call mints its own.
 * - The constrained endpoint accepts the setup with or without the model; the
 *   token already binds it. We send it explicitly because it reads better.
 * - Input audio is `realtimeInput.audio` as base64 PCM16 with the rate in the
 *   mime type. Output arrives as `serverContent.modelTurn.parts[].inlineData`.
 * - Video is `realtimeInput.video` with image/jpeg, at most one frame a second.
 */

import type { CallActivity, CallPhase, InlineTool, PhonicEvent, ToolCall } from "./protocol"
import { DEFAULT_TOOL_TIMEOUT_MS, MAX_TOOL_TIMEOUT_MS, MIN_TOOL_TIMEOUT_MS } from "./protocol"
import type { SentienceBridge } from "./sentience"

export interface GeminiStartOptions {
  /** Short-lived token minted by the server half; never the API key. */
  token: string
  /** Minted again for the single reconnect attempt. */
  refreshToken?: () => Promise<string>
  model?: string
  systemPrompt?: string
  tools: InlineTool[]
  /**
   * Optional Sentience memory bridge (see sentience.ts). When enabled, its
   * five core voice tools are declared in the setup (replacing same-named
   * declarations), its dispatcher answers those calls, and finished spoken
   * turns are appended to the SessionLog. Absent or disabled: no change.
   */
  sentience?: SentienceBridge
  /** A prebuilt Gemini voice name, such as "Puck". */
  voice?: string
  /** "minimal" | "low" | "medium" | "high". */
  thinking?: string
  /** Turn on Google Search grounding for this session. */
  search?: boolean
  /**
   * How quickly a pause ends the caller's turn. "patient" (the default) waits
   * through the long, um-filled turns of real work; "snappy" answers sooner.
   */
  turnTaking?: string
  /** Spoken once, word for word, when a fresh call (not a resume) goes live. */
  greeting?: string
  /** The resumption handle, so a redial within seconds can rejoin the same call. */
  resumeHandle?: string
  /** Fetches one JPEG frame, or null. Called at most once a second. */
  frames?: () => Promise<string | null>
  /**
   * A short recap of the conversation so far, sent after a rejoin. Resuming the
   * socket does not reliably restore what was said, so the call hands it back.
   */
  recap?: () => string | Promise<string>
  /**
   * "vad" (the default): the server detects turns from a continuous microphone.
   * "ptt": push-to-talk, like Grok. Automatic activity detection is off, the
   * caller's turn is framed with activityStart / activityEnd, and only held
   * audio (plus a short pre-roll and tail) is sent, so silence is never billed.
   */
  turnMode?: "ptt" | "vad"
  /** Push-to-talk only: hang the socket up after this long idle; the next press (or a result) redials. 0 = never. Default 3 min. */
  idleHangupMs?: number
  /** Called when the socket is parked after an idle hang-up (true) or redialled (false). */
  onParked?: (parked: boolean) => void
  /**
   * Caps the conversation history the server keeps (and bills again on every
   * turn): when the context passes `triggerTokens`, the oldest turns are
   * dropped down to `targetTokens`. The system prompt is always kept.
   */
  compression?: { triggerTokens: number; targetTokens: number }
  handlers: {
    onAudio(base64: string): void
    onEvent(event: PhonicEvent): void
    onTool(call: ToolCall): Promise<unknown>
  }
  signal?: AbortSignal
}

export interface GeminiHandle {
  sendAudio(base64: string): void
  /** Tells the server the caller has stopped speaking, so it can answer. */
  endTurn(): void
  /** Something the developer typed: it reaches the model as their own words. */
  say(text: string): void
  /**
   * A line the app wants spoken word for word (progress, "the job finished"),
   * the way Phonic's `say` works. It is never presented as the developer's own
   * words. Over a reply, the caller or a running tool it waits for the turn to
   * end (up to 30 s) instead. True when it was sent or queued.
   */
  announce(text: string): boolean
  /**
   * The caller started talking over the reply (detected locally). Interrupts
   * the reply on the server and drops the rest of its audio. False if there
   * was no reply to interrupt.
   */
  bargeIn(): boolean
  /** Which model reply is playing; changes only when a new reply starts. */
  replyId(): number
  mute(muted: boolean): void
  applyVoice(voice: string, speed: number): void
  note(text: string): void
  conversationId(): string | null
  /** The resumption handle, if the server has given one. */
  resumeHandle(): string | null
  /** Push-to-talk: the caller pressed (cuts a reply) / let go (sends the turn). No-ops on "vad". */
  pttPress(): void
  pttRelease(): void
  holding(): boolean
  /**
   * A finished background result (a job, the coding session) for the caller.
   * Never dropped or rate-limited: held until Gemini and the caller are idle (a
   * parked call redials for it), then Gemini tells him in plain words.
   */
  report(text: string): void
  /** Results not spoken yet, so the window can carry them to the next call. */
  pendingReports(): string[]
  /** True while the socket is hung up after idle (push-to-talk only). */
  idleParked(): boolean
  end(): void
}

const ENDPOINT =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained"

const DEFAULT_MODEL = "gemini-4-live"
const RECONNECT_DELAY_MS = 600
const CONNECT_TIMEOUT_MS = 15_000
/** Gemini takes at most one video frame a second; going faster is rejected. */
const FRAME_INTERVAL_MS = 1_000
const SAY_MAX_CHARS = 1_000
/**
 * Turn detection, matching the Hermes gemini-live plugin's "snappy" mode:
 * high end-of-speech sensitivity and 350 ms of silence before the turn ends.
 */
const SNAPPY_ACTIVITY_DETECTION = {
  automaticActivityDetection: { endOfSpeechSensitivity: "END_SENSITIVITY_HIGH", silenceDurationMs: 350 },
}
/**
 * Turn detection for long, thinking-out-loud turns: low end-of-speech
 * sensitivity and 900 ms of silence, so an "um" pause does not end the turn.
 * The default for real work; "snappy" stays selectable (reversible setting).
 */
const PATIENT_ACTIVITY_DETECTION = {
  automaticActivityDetection: { endOfSpeechSensitivity: "END_SENSITIVITY_LOW", silenceDurationMs: 900 },
}

export function activityDetection(turnTaking: string | undefined): Record<string, unknown> {
  return turnTaking === "snappy" ? SNAPPY_ACTIVITY_DETECTION : PATIENT_ACTIVITY_DETECTION
}

/** The same words Phonic's engine returns, so both engines fail the same way. */
const TOOL_ERROR_OUTPUT = "The tool failed. Tell the user it did not work."
const TOOL_TIMEOUT_OUTPUT = "That took too long. Tell the user to try again."

/**
 * How a finished background (NON_BLOCKING) tool result is delivered. Hand-offs
 * wait until the model has finished its sentence; bookkeeping tools are silent.
 * Anything else interrupts, which is Google's documented default behaviour.
 */
const RESULT_SCHEDULING: Record<string, string> = {
  ask_opencode: "WHEN_IDLE",
  spawn_task: "WHEN_IDLE",
  stay_silent: "SILENT",
  remember: "SILENT",
  forget: "SILENT",
}

/**
 * Background tools: the model should not sit and wait for these. They are
 * declared NON_BLOCKING (even when sync in the Phonic contract) so their
 * scheduling above actually applies.
 */
export const BACKGROUND_TOOLS: ReadonlySet<string> = new Set(Object.keys(RESULT_SCHEDULING))
/**
 * Background tools whose work has already happened by the time the result
 * comes back (a job was started, a question was answered). If the server
 * cancels the call, the result is still handed over as context, so the model
 * never loses track of a job it started.
 */
const KEEP_ON_CANCEL: ReadonlySet<string> = new Set(["spawn_task", "ask_opencode"])

/** Gemini allows BLOCKING tools and result scheduling only in minimal thinking. */
export function blockingAllowed(thinking: string | undefined): boolean {
  return !thinking || thinking === "minimal"
}

/** Clamped exactly like phonic.ts, so a tool times out at the same point on both engines. */
function clampTimeout(value: number | undefined): number {
  const timeout = value ?? DEFAULT_TOOL_TIMEOUT_MS
  if (!Number.isFinite(timeout)) return DEFAULT_TOOL_TIMEOUT_MS
  return Math.min(MAX_TOOL_TIMEOUT_MS, Math.max(MIN_TOOL_TIMEOUT_MS, timeout))
}

/** Is this tool asynchronous in the Phonic contract? */
function isAsyncTool(tool: InlineTool): boolean {
  return "tool_schema" in tool && tool.execution_mode === "async"
}

function toolName(tool: InlineTool): string {
  return "tool_schema" in tool ? tool.tool_schema.function.name : tool.name
}

/** Runs in the background on Gemini: async in the Phonic contract, or a background tool. */
export function isBackgroundTool(tool: InlineTool): boolean {
  return isAsyncTool(tool) || BACKGROUND_TOOLS.has(toolName(tool))
}

/** Close codes that no amount of rejoining fixes: the setup or the key is wrong. */
function isFatalClose(code: number, reason: string): boolean {
  if (code === 1007 || code === 1008) return true
  return /api key|permission|denied|quota|exceeded|billing|unauthenticated/i.test(reason)
}

/** A refused key or permission: the same on every attempt, with or without the handle. */
export function isAuthClose(code: number, reason: string): boolean {
  return code === 1008 || /api key|permission|denied|unauthenticated|unauthori[sz]ed/i.test(reason)
}

/** A used-up quota: retrying (with or without the handle) cannot help right now. */
export function isQuotaClose(reason: string): boolean {
  return /quota|exceeded|resource_exhausted|rate limit|billing/i.test(reason)
}

/** Plain words for a close, so the caller hears what actually happened. */
export function describeClose(code: number, reason: string): string {
  const why = reason ? ` Google said: ${reason.slice(0, 160)}` : ""
  if (/quota|exceeded|resource_exhausted|rate/i.test(reason)) {
    return `Gemini's quota for this key is used up (${code}). Wait a minute or switch to a paid key.${why}`
  }
  if (/api key|permission|denied|unauthenticated|token/i.test(reason) || code === 1008) {
    return `Gemini refused the session token (${code}). Check the Google API key, then try again.${why}`
  }
  if (code === 1007) return `Gemini rejected the call setup (1007).${why}`
  if (code === 1011) return `Google's Live service kept dropping the session (1011) and rejoining gave up.${why}`
  return `The Gemini connection closed (${code}) and could not be restored.${why}`
}
/** Mic frames held while the socket is not ready: about 5 s of 20 ms frames. */
const MAX_PENDING_AUDIO = 250

/**
 * History cap (cost control). Live has no context caching: everything kept in
 * the context, audio included, is billed again on every turn. The prompt and
 * the 31 tool schemas are about 8k tokens; this keeps roughly 3 to 8 minutes of
 * talk on top (25 audio tokens a second), then drops the oldest turns. Older
 * talk is still reachable through recall_calls and the call-state file.
 */
export const GEMINI_COMPRESSION = { triggerTokens: 20_000, targetTokens: 12_000 }

/** Push-to-talk: the last ~260 ms before a press (13 frames of 20 ms), so the first word is not clipped. */
export const PTT_PRE_ROLL_FRAMES = 13
/** A hold shorter than this is a tap: nothing is sent (a tap over a reply still stops it). */
export const PTT_MIN_TURN_MS = 200
/**
 * Audio kept flowing after release before activityEnd. Google's "at least 500 ms"
 * advice is for a client-side voice detector that guesses the end of speech and
 * could mistake a pause for the end; a physical release is the caller's own end
 * of turn, and the server acts on activityEnd at once. 200 ms only keeps a last
 * syllable that trails the release; it adds 300 ms less latency and billed audio
 * than 500 ms.
 */
export const PTT_TAIL_MS = 200
/** About 30 s of 20 ms frames: the turn kept for a replay onto a new socket. */
const PTT_MAX_TURN_FRAMES = 1_500
const DEFAULT_IDLE_HANGUP_MS = 180_000
const IDLE_CHECK_MS = 5_000
/** A released turn that gets no answer at all within this long stops showing "thinking". */
const REPLY_WAIT_MS = 15_000

/** The realtimeInputConfig for a turn mode: push-to-talk turns automatic detection off. */
export function realtimeInputConfig(turnMode: string | undefined, turnTaking: string | undefined): Record<string, unknown> {
  if (turnMode === "ptt") return { automaticActivityDetection: { disabled: true } }
  return activityDetection(turnTaking)
}

/** Diagnostics only; a console that throws must never break the call. */
function log(...parts: unknown[]): void {
  try {
    console.log("[phonic-voice] gemini", ...parts)
  } catch {
    // Logging must never break a call.
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
}

function isWireTool(tool: InlineTool): tool is Extract<InlineTool, { type: "custom_websocket" }> {
  return "tool_schema" in tool
}

/**
 * Gemini wants an OpenAPI subset; our tool schemas are already close.
 *
 * Behaviour follows the Phonic contract. On gemini-4-live a declaration with no
 * `behavior` is NON_BLOCKING, so a "sync" tool (read_file, run_command, look)
 * let the model talk on and guess before the result came back. Sync tools are
 * now BLOCKING; async ones (ask_opencode) and the background tools
 * (spawn_task, remember, forget, stay_silent) are NON_BLOCKING. Above minimal
 * thinking Google only accepts NON_BLOCKING, so everything is NON_BLOCKING there.
 */
export function toDeclaration(tool: InlineTool, allowBlocking = true): Record<string, unknown> {
  const behavior = !allowBlocking || isBackgroundTool(tool) ? "NON_BLOCKING" : "BLOCKING"
  if (isWireTool(tool)) {
    const fn = tool.tool_schema.function
    return {
      name: fn.name,
      description: fn.description,
      parameters: upperCaseTypes(fn.parameters),
      behavior,
    }
  }
  return {
    name: tool.name,
    description: tool.description,
    parameters: upperCaseTypes(tool.parameters),
    behavior,
  }
}

/**
 * Gemini's schema dialect wants `OBJECT`/`STRING`, not `object`/`string`, and
 * rejects `additionalProperties`. Converting here keeps the tool list authored
 * once, in the shape both engines understand.
 */
function upperCaseTypes(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(upperCaseTypes)
  const record = asRecord(schema)
  if (!record) return schema
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (key === "additionalProperties" || key === "strict") continue
    if (key === "type" && typeof value === "string") {
      out.type = value.toUpperCase()
      continue
    }
    out[key] = upperCaseTypes(value)
  }
  return out
}

export function startGemini(options: GeminiStartOptions): GeminiHandle {
  const { token, refreshToken, resumeHandle: startingHandle, model, systemPrompt, tools, voice, thinking, search, frames, recap, handlers, signal } = options
  const allowBlocking = blockingAllowed(thinking)
  /** Per-tool facts taken from the Phonic contract: timeout and async-ness. */
  const toolInfo = new Map<string, { timeoutMs: number; async: boolean }>()
  for (const tool of tools) {
    const name = isWireTool(tool) ? tool.tool_schema.function.name : tool.name
    const timeout = isWireTool(tool) ? tool.tool_call_output_timeout_ms : tool.timeoutMs
    toolInfo.set(name, { timeoutMs: clampTimeout(timeout), async: isBackgroundTool(tool) })
  }
  // Sentience tools (when bridged) get their core timeouts too, so a slow
  // `ask` races the same clock as every other tool in runTool.
  const sentience = options.sentience?.enabled ? options.sentience : undefined
  if (sentience) {
    for (const tool of sentience.inlineTools()) {
      if (toolName(tool) === "") continue
      const timeout = isWireTool(tool) ? tool.tool_call_output_timeout_ms : tool.timeoutMs
      toolInfo.set(toolName(tool), { timeoutMs: clampTimeout(timeout), async: isBackgroundTool(tool) })
    }
  }

  let socket: WebSocket | null = null
  let phase: CallPhase = "idle"
  let activity: CallActivity = "quiet"
  let ended = false
  let ready = false
  /** How many times this call has rejoined after a drop. */
  let rejoins = 0
  /** Rejoining is cheap and keeps the conversation, so allow a good few. */
  const MAX_REJOINS = 40
  let muted = false
  let conversationId: string | null = null
  let currentToken = token
  /** Handle from the server that lets a reconnect rejoin the same conversation. */
  let resumeHandle: string | null = startingHandle ?? null
  let assistantText = ""
  let userText = ""
  let frameTimer: ReturnType<typeof setInterval> | null = null
  let connectTimer: ReturnType<typeof setTimeout> | null = null
  const pendingAudio: string[] = []
  const pendingTools = new Map<string, string>()
  /** Calls the server cancelled (the caller talked over them); their results are dropped. */
  const cancelledTools = new Set<string>()
  /** Calls whose result has already gone out, so a rotation can never send one twice. */
  const answeredTools = new Set<string>()
  /** Blocking tools still running: announcements wait rather than talk over them. */
  let blockingRunning = 0
  /** Context notes held while the model is mid-reply, sent once it finishes. */
  const heldNotes: string[] = []
  /** The socket being retired after a goAway; it keeps playing until the new one is ready. */
  let draining: WebSocket | null = null
  /** A planned rotation (goAway) is in progress. */
  let rotating = false
  /** Tool results that finished while no ready socket existed; replayed on the new session. */
  const heldResults: { id: string; name: string; output: unknown; redeliver?: boolean }[] = []
  /** Timings for the logs. */
  const callStartedAt = Date.now()
  let connectStartedAt = 0
  let rejoinStartedAt = 0
  let lastUserAt = 0
  let awaitingReply = false
  let firstAudioLogged = false
  let greeted = false
  /** A session of this call has reached setupComplete at least once. */
  let hadSetup = false
  /** Bumped by every reconnect; a stale rotation sees it changed and stands down. */
  let dialGen = 0
  /** Narration waiting for the caller or the model to finish (spoken at turn end). */
  const heldAnnouncements: { text: string; at: number }[] = []
  /** After a barge-in, the rest of the interrupted reply is thrown away. */
  let discardingReply = false
  let lastBargeInAt = 0
  /** Counts model replies; a new one starts with its first audio after a pause. */
  let replySeq = 0
  /** True when the last reply has ended (or none started), so the next audio starts a new reply. */
  let replyEnded = true
  /**
   * WHEN_IDLE results sent on the current socket that the model has not shown
   * any sign of taking in yet (no output from it since). Only these are re-sent,
   * as context, if the socket drops; anything acknowledged is never repeated.
   */
  const unackedResults = new Map<string, { name: string; output: unknown; replyId: number }>()
  /** Every tool call id seen this call: a repeated id runs once and answers once. */
  const seenToolIds = new Set<string>()
  /** Set once a rejected resumption handle has been dropped for a fresh session. */
  let triedFresh = false

  // Push-to-talk (turnMode "ptt").
  const ptt = options.turnMode === "ptt"
  const idleHangupMs = ptt ? Math.max(0, options.idleHangupMs ?? DEFAULT_IDLE_HANGUP_MS) : 0
  /** idle: no turn. pending: held, shorter than a tap. open: streaming. tail: released, still sending the tail. closing: released while the socket was not ready. */
  let holdState: "idle" | "pending" | "open" | "tail" | "closing" = "idle"
  const preRoll: string[] = []
  /** Every frame of the current turn (pre-roll included), so it can be replayed onto a new socket. */
  let turnFrames: string[] = []
  /** The socket that has seen activityStart (and the turn so far). */
  let turnSentOn: WebSocket | null = null
  let minTurnTimer: ReturnType<typeof setTimeout> | null = null
  let tailTimer: ReturnType<typeof setTimeout> | null = null
  let replyWaitTimer: ReturnType<typeof setTimeout> | null = null
  let idleTimer: ReturnType<typeof setInterval> | null = null
  let lastBusyAt = Date.now()
  /** Hung up after idle; the next press (or a result) redials and resumes. */
  let parked = false
  /** The socket coming up is a redial after an idle hang-up (no recap: the handle carries the call). */
  let wakingFromIdle = false
  /** The caller's words were shown already for this turn (push-to-talk shows them once the reply starts). */
  let userShown = ""
  /** Results for the caller, never dropped; in flight until the reply that tells them ends. */
  const reports: string[] = []
  let reportsInFlight: string[] = []
  // Token use reported per session; a call spans several sessions (rejoins, idle redials).
  const usageCarried = { audioIn: 0, audioOut: 0, otherIn: 0, otherOut: 0 }
  let usageLatest = { audioIn: 0, audioOut: 0, otherIn: 0, otherOut: 0 }
  let usageSocket: WebSocket | null = null

  function emit(event: PhonicEvent): void {
    try {
      handlers.onEvent(event)
    } catch {
      // A UI listener must never break the socket loop.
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

  function send(payload: unknown): void {
    if (socket === null || socket.readyState !== WebSocket.OPEN) return
    try {
      socket.send(JSON.stringify(payload))
    } catch {
      // The close handler reports the loss.
    }
  }

  function startFrames(): void {
    if (frameTimer !== null || frames === undefined) return
    let busy = false
    frameTimer = setInterval(() => {
      if (ended || !ready || busy) return
      busy = true
      void (async () => {
        try {
          const data = await frames()
          if (data && !ended && ready) {
            send({ realtimeInput: { video: { mimeType: "image/jpeg", data } } })
          }
        } catch {
          // A missed frame is nothing; the next one is a second away.
        } finally {
          busy = false
        }
      })()
    }, FRAME_INTERVAL_MS)
  }

  function stopFrames(): void {
    if (frameTimer !== null) {
      clearInterval(frameTimer)
      frameTimer = null
    }
  }

  function flushAudio(): void {
    while (pendingAudio.length > 0 && ready) {
      const chunk = pendingAudio.shift()
      if (chunk !== undefined) send({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: chunk } } })
    }
  }

  function finishAssistant(): void {
    const text = assistantText.trim()
    assistantText = ""
    if (text.length === 0) return
    sentience?.logTurn("assistant", text)
    emit({ type: "transcript", transcript: { role: "assistant", text, final: true } })
  }

  function finishUser(): void {
    const text = userText.trim()
    userText = ""
    const shown = userShown
    userShown = ""
    if (text.length === 0 || text === shown) return
    sentience?.logTurn("user", text)
    // Push-to-talk: words that grew after they were shown rewrite that line.
    emit({ type: "transcript", transcript: { role: "user", text, final: true, ...(shown ? { replace: true } : {}) } })
  }

  /** Push-to-talk: the caller's words, settled, as soon as the reply starts (or as they grow after). */
  function showUserWords(): void {
    const text = userText.trim()
    if (!text || text === userShown) return
    const replace = userShown.length > 0
    userShown = text
    emit({ type: "transcript", transcript: { role: "user", text, final: true, ...(replace ? { replace: true } : {}) } })
  }

  /** The model started answering: in push-to-talk, the caller's turn is over and can be shown. */
  function replyStarted(): void {
    clearReplyWait()
    if (ptt && holdState === "idle") showUserWords()
  }

  async function runTool(call: ToolCall): Promise<void> {
    emit({ type: "tool", call })
    log("tool_call", call.name)
    setActivity("thinking")
    const info = toolInfo.get(call.name) ?? { timeoutMs: DEFAULT_TOOL_TIMEOUT_MS, async: false }
    const nonBlocking = !allowBlocking || info.async
    if (!nonBlocking) blockingRunning += 1
    // Race the tool against its own Phonic timeout, half a second early, so a
    // hung look or run_command answers "took too long" instead of waiting forever.
    const TIMEOUT = Symbol("tool-timeout")
    let timer: ReturnType<typeof setTimeout> | null = null
    const timeoutPromise = new Promise<typeof TIMEOUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMEOUT), Math.max(MIN_TOOL_TIMEOUT_MS, info.timeoutMs - 500))
    })
    let output: unknown
    try {
      // Sentience tools are answered by the core dispatcher; everything else
      // keeps going through the window's own tool handler.
      const run =
        sentience?.isSentienceTool(call.name) === true
          ? () => sentience.onTool(call)
          : () => handlers.onTool(call)
      const result = await Promise.race([Promise.resolve().then(run), timeoutPromise])
      if (result === TIMEOUT) {
        output = TOOL_TIMEOUT_OUTPUT
        log("tool timed out:", call.name, "after", info.timeoutMs, "ms")
      } else {
        output = result
      }
    } catch {
      output = TOOL_ERROR_OUTPUT
    } finally {
      if (timer !== null) clearTimeout(timer)
      if (!nonBlocking) blockingRunning = Math.max(0, blockingRunning - 1)
    }
    if (ended) return
    pendingTools.delete(call.id)
    if (cancelledTools.delete(call.id)) {
      if (KEEP_ON_CANCEL.has(call.name)) {
        // The work already happened; tell the model as context, never lose it.
        note(cancelledResultNote(call.name, output))
        log("cancelled tool finished; result kept as context:", call.name)
      } else {
        log("dropped result of cancelled tool:", call.name)
      }
      return
    }
    if (answeredTools.has(call.id)) return
    if (!ready || rotating || socket === null || socket.readyState !== WebSocket.OPEN) {
      // The connection is switching over. The new session may not know this
      // call id, so the result is handed back as context once it is live.
      if (!heldResults.some((held) => held.id === call.id)) heldResults.push({ id: call.id, name: call.name, output })
      log("held tool result until the connection is back:", call.name)
      return
    }
    answeredTools.add(call.id)
    const response: Record<string, unknown> = { result: output }
    if (nonBlocking && allowBlocking) {
      // Scheduling is only accepted in minimal thinking.
      response.scheduling = RESULT_SCHEDULING[call.name] ?? "INTERRUPT"
    }
    if (nonBlocking && RESULT_SCHEDULING[call.name] === "WHEN_IDLE") {
      // Kept until a turn finishes on this socket; a drop before then re-sends it.
      // The reply that was current when it was sent: it is only taken in once
      // that reply has ended, or a later reply has started.
      unackedResults.set(call.id, { name: call.name, output, replyId: replySeq })
    }
    if (!nonBlocking && !ptt) {
      // Close the audio turn first. With a continuous microphone the server keeps
      // waiting for more speech, and a tool result on an open turn makes it end
      // silently instead of speaking the answer. Background results are left
      // alone: the caller may be mid-sentence when one lands.
      send({ realtimeInput: { audioStreamEnd: true } })
    }
    send({
      toolResponse: {
        functionResponses: [{ id: call.id, name: call.name, response }],
      },
    })
    // If the model never speaks after the result, "thinking" must not hold results and the idle hang-up forever.
    if (ptt) armReplyWait()
  }

  function cancelledResultNote(name: string, output: unknown): string {
    let text = ""
    try {
      text = JSON.stringify(output ?? {})
    } catch {
      text = String(output)
    }
    return `[App note] The ${name} call you made earlier was cancelled on your side, but it had already run. Its result, for your context: ${text.slice(0, 3000)}`
  }

  /** Drops a cancelled call from every queue it could still be waiting in. */
  function cancelTool(id: string): void {
    if (pendingTools.delete(id)) {
      cancelledTools.add(id)
      return
    }
    unackedResults.delete(id)
    const index = heldResults.findIndex((held) => held.id === id)
    if (index < 0) return
    const [held] = heldResults.splice(index, 1)
    answeredTools.add(id)
    if (KEEP_ON_CANCEL.has(held.name)) note(cancelledResultNote(held.name, held.output))
    log("cancelled a held tool result:", held.name)
  }

  function releaseHeldResults(): void {
    while (heldResults.length > 0) {
      const held = heldResults.shift()
      if (!held) continue
      if (answeredTools.has(held.id) && !held.redeliver) continue
      answeredTools.add(held.id)
      let text = ""
      try {
        text = JSON.stringify(held.output ?? {})
      } catch {
        text = String(held.output)
      }
      if (held.redeliver) {
        // Sent before the drop but never taken in: context only, never a user
        // turn, so the model does not answer it as if the developer spoke.
        send({
          clientContent: {
            turns: [{ role: "user", parts: [{ text: `[App note, context only: do not answer this note.] The ${held.name} result you were sent just before the connection switched over: ${text.slice(0, 3000)}` }] }],
            turnComplete: false,
          },
        })
        continue
      }
      send({
        clientContent: {
          turns: [
            {
              role: "user",
              parts: [
                {
                  text: `The ${held.name} tool finished while the connection was switching over. Its result: ${text.slice(0, 3000)}\nTell the developer what it says, briefly.`,
                },
              ],
            },
          ],
          turnComplete: true,
        },
      })
    }
  }

  /**
   * Gemini warns before it ends a session. Open the next socket now, resuming
   * with the handle, and keep the old one playing until the new one is ready,
   * so the caller hears no gap and loses nothing they said.
   */
  function rotate(timeLeft: unknown): void {
    if (ended || rotating || refreshToken === undefined || rejoins >= MAX_REJOINS) return
    log("goAway received, time left:", typeof timeLeft === "string" ? timeLeft : "?", "- rotating early")
    rotating = true
    rejoins += 1
    rejoinStartedAt = Date.now()
    const gen = ++dialGen
    const retiring = socket
    void (async () => {
      try {
        const fresh = await refreshToken()
        if (typeof fresh === "string" && fresh.length > 0) currentToken = fresh
      } catch {
        // The original token is single-use; the close path will retry.
      }
      // The old socket closed meanwhile and the close path is already
      // rejoining: one reconnect in flight, never two.
      if (ended || gen !== dialGen || socket !== retiring || retiring === null) {
        log("rotation stood down: another reconnect is in flight")
        return
      }
      draining = retiring
      connect()
    })()
  }

  function handleMessage(raw: string, source: WebSocket | null = socket): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    const message = asRecord(parsed)
    if (!message) return

    if (message.setupComplete) {
      ready = true
      if (draining !== null) {
        const old = draining
        draining = null
        try {
          old.close(1000, "rotated")
        } catch {
          // Already gone.
        }
      }
      if (rejoinStartedAt > 0) {
        log("rejoin done in", Date.now() - rejoinStartedAt, "ms; resending", pendingAudio.length, "mic frames and", heldResults.length, "tool results")
        rejoinStartedAt = 0
      } else {
        log("setup complete in", Date.now() - connectStartedAt, "ms")
      }
      rotating = false
      const wasLive = hadSetup
      hadSetup = true
      setPhase("live")
      flushAudio()
      if (ptt) resumeTurn()
      startFrames()
      releaseHeldResults()
      flushNotes()
      const wokeFromIdle = wakingFromIdle
      wakingFromIdle = false
      // After a rejoin the socket is back but the conversation is not: hand it
      // back explicitly, or the model answers as if the call had just started.
      if (wasLive && recap !== undefined && !(wokeFromIdle && resumeHandle !== null)) {
        // The recap is built fresh at each rejoin (the call-state file may have
        // changed); it goes to this socket only, and only if it is still current.
        const target = socket
        void (async () => {
          let text = ""
          try {
            text = String((await recap()) ?? "").trim()
          } catch {
            text = ""
          }
          if (text.length === 0 || ended || socket !== target || !ready) return
          send({
            clientContent: {
              turns: [
                {
                  role: "user",
                  parts: [{ text: `The connection dropped and came back. Do not reply to this message. Here is what was said before it dropped, for your context only:\n\n${text}` }],
                },
              ],
            },
          })
        })()
      }
      // A fresh call says hello once, as Phonic does, on its first successful
      // setup (even if an earlier attempt dropped before setup), never on rejoins.
      if (!wasLive && !startingHandle && !greeted && options.greeting) {
        greeted = true
        announce(options.greeting)
      }
      flushAnnouncements()
      flushReports()
      return
    }

    if (message.sessionResumptionUpdate) {
      // The server hands out a handle that lets a reconnect rejoin this same
      // conversation instead of starting a new one.
      const update = asRecord(message.sessionResumptionUpdate) ?? {}
      if (typeof update.newHandle === "string" && update.newHandle.length > 0) {
        resumeHandle = update.newHandle
      }
      return
    }

    if (message.goAway) {
      rotate(asRecord(message.goAway)?.timeLeft)
      return
    }

    if (message.toolCall) {
      // A tool call is the model acting on a new turn: the interrupted reply is over.
      stopDiscarding()
      const calls = (asRecord(message.toolCall)?.functionCalls ?? []) as unknown[]
      for (const entry of calls) {
        const call = asRecord(entry)
        if (!call) continue
        const id = typeof call.id === "string" ? call.id : ""
        const name = typeof call.name === "string" ? call.name : ""
        if (!id || !name) continue
        if (seenToolIds.has(id)) {
          log("ignored a repeated tool call id:", name)
          continue
        }
        seenToolIds.add(id)
        pendingTools.set(id, name)
        void runTool({ id, name, parameters: asRecord(call.args) ?? {} })
      }
      return
    }

    if (message.toolCallCancellation) {
      const ids = (asRecord(message.toolCallCancellation)?.ids ?? []) as unknown[]
      for (const id of ids) {
        if (typeof id === "string") cancelTool(id)
      }
      return
    }

    // What the server says this session has cost, in tokens. Cumulative, so the
    // latest snapshot replaces the one before it.
    const usage = asRecord(message.usageMetadata)
    if (usage) {
      const tokens = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0)
      const split = (list: unknown): { audio: number; other: number; seen: boolean } => {
        let audio = 0
        let other = 0
        let seen = false
        for (const entry of Array.isArray(list) ? list : []) {
          const item = asRecord(entry)
          if (!item) continue
          seen = true
          const count = tokens(item.tokenCount)
          const modality = typeof item.modality === "string" ? item.modality.toUpperCase() : ""
          if (modality === "AUDIO") audio += count
          else other += count
        }
        return { audio, other, seen }
      }
      const prompt = split(usage.promptTokensDetails)
      const response = split(usage.responseTokensDetails)
      // Each session reports its own running total; a call that rejoined or
      // redialled after idle adds the earlier sessions' last totals.
      if (source !== usageSocket) {
        if (usageSocket !== null) {
          usageCarried.audioIn += usageLatest.audioIn
          usageCarried.audioOut += usageLatest.audioOut
          usageCarried.otherIn += usageLatest.otherIn
          usageCarried.otherOut += usageLatest.otherOut
        }
        usageSocket = source
      }
      usageLatest = {
        audioIn: prompt.audio,
        audioOut: response.audio,
        // Servers that send only totals cannot say which were audio.
        otherIn: prompt.seen ? prompt.other : tokens(usage.promptTokenCount),
        otherOut: response.seen ? response.other : tokens(usage.responseTokenCount),
      }
      emit({
        type: "usage",
        usage: {
          audioIn: usageCarried.audioIn + usageLatest.audioIn,
          audioOut: usageCarried.audioOut + usageLatest.audioOut,
          otherIn: usageCarried.otherIn + usageLatest.otherIn,
          otherOut: usageCarried.otherOut + usageLatest.otherOut,
        },
      })
    }

    const content = asRecord(message.serverContent)
    if (!content) {
      if (message.error) {
        const detail = asRecord(message.error) ?? {}
        emit({
          type: "failure",
          failure: {
            kind: typeof detail.code === "string" ? detail.code : "gemini_error",
            message:
              typeof detail.message === "string"
                ? /quota|exhausted|rate/i.test(detail.message)
                  ? `Gemini's quota for this key is used up. ${detail.message.slice(0, 200)}`
                  : detail.message.slice(0, 300)
                : "Gemini reported an error.",
          },
        })
      }
      return
    }

    const ending = content.interrupted === true || content.turnComplete === true || content.generationComplete === true
    const wasDiscarding = discardingReply
    if (content.interrupted === true) {
      stopDiscarding()
      finishAssistant()
      setActivity("user")
    }

    // After a local barge-in the interrupted reply is thrown away until the
    // server ends it: no audio, no text, no "speaking" - including in the very
    // message that carries the ending.
    if (wasDiscarding) {
      const transcript = asRecord(content.inputTranscription)
      if (transcript && typeof transcript.text === "string" && transcript.text.length > 0) {
        userText += transcript.text
        if (!ptt) {
          lastUserAt = Date.now()
          awaitingReply = true
          emit({ type: "transcript", transcript: { role: "user", text: userText, final: false } })
        }
      }
      if (!ending) return
      stopDiscarding()
      endOfReply(content.turnComplete === true)
      return
    }

    const modelTurn = asRecord(content.modelTurn)
    const parts = (modelTurn?.parts ?? []) as unknown[]
    for (const entry of parts) {
      const part = asRecord(entry)
      if (!part) continue
      const inline = asRecord(part.inlineData)
      if (inline && typeof inline.data === "string" && inline.data.length > 0) {
        replyStarted()
        if (!firstAudioLogged) {
          firstAudioLogged = true
          log("first audio of the call", Date.now() - callStartedAt, "ms after start")
        }
        // A reply starts with the first audio after the previous one ended. A tool
        // call or a pause inside a reply does not make it a new reply.
        if (replyEnded) {
          replyEnded = false
          replySeq += 1
          // A later reply has started: results sent before it have been taken in.
          for (const [id, held] of unackedResults) if (held.replyId < replySeq) unackedResults.delete(id)
        }
        if (awaitingReply) {
          awaitingReply = false
          if (lastUserAt > 0) log("time to first audio", Date.now() - lastUserAt, "ms after the caller's last words")
        }
        setActivity("speaking")
        try {
          handlers.onAudio(inline.data)
        } catch {
          // A player rejection must not kill the socket.
        }
      }
      if (typeof part.text === "string" && part.text.length > 0) {
        setActivity("speaking")
        assistantText += part.text
        emit({ type: "transcript", transcript: { role: "assistant", text: assistantText, final: false } })
      }
    }

    const outTranscript = asRecord(content.outputTranscription)
    if (outTranscript && typeof outTranscript.text === "string" && outTranscript.text.length > 0) {
      replyStarted()
      setActivity("speaking")
      assistantText += outTranscript.text
      emit({ type: "transcript", transcript: { role: "assistant", text: assistantText, final: false } })
    }

    const inTranscript = asRecord(content.inputTranscription)
    if (inTranscript && typeof inTranscript.text === "string" && inTranscript.text.length > 0) {
      if (ptt) {
        // Push-to-talk: the turn is framed by the hold, and its transcript often
        // lands after the reply started. It must not flag "the caller is talking"
        // (that cuts the reply's audio); the words are shown once, settled,
        // where the turn was released (the window places them).
        userText += inTranscript.text
        if (userShown) showUserWords()
      } else {
        setActivity("user")
        lastUserAt = Date.now()
        awaitingReply = true
        userText += inTranscript.text
        emit({ type: "transcript", transcript: { role: "user", text: userText, final: false } })
      }
    }

    if (content.interrupted === true || content.turnComplete === true || content.generationComplete === true) {
      endOfReply(content.turnComplete === true)
    }
  }

  /** The server ended the reply: results sent during it have been taken in, and held lines can go. */
  function endOfReply(turnComplete: boolean): void {
    replyEnded = true
    unackedResults.clear()
    if (!turnComplete) return
    clearReplyWait()
    // The caller's words first, so the saved call reads in the order it was said.
    finishUser()
    finishAssistant()
    // A result told in this reply has been delivered.
    reportsInFlight = []
    if (activity === "speaking" || (activity === "user" && holdState === "idle") || (activity === "thinking" && blockingRunning === 0)) setActivity("quiet")
    lastBusyAt = Date.now()
    flushNotes()
    flushAnnouncements()
    flushReports()
  }

  function connect(): void {
    if (ended) return
    let next: WebSocket
    try {
      next = new WebSocket(`${ENDPOINT}?access_token=${encodeURIComponent(currentToken)}`)
    } catch {
      emit({ type: "failure", failure: { kind: "connection_failed", message: "Could not open the voice connection." } })
      setPhase("failed")
      return
    }
    next.binaryType = "arraybuffer"
    // Only one live dial at a time: a socket that is not the one being drained
    // is closed properly before it is replaced, never left open.
    const stale = socket
    if (stale !== null && stale !== draining) {
      try {
        stale.close(1000, "replaced")
      } catch {
        // Already gone.
      }
    }
    socket = next
    ready = false
    connectStartedAt = Date.now()
    log("engine: gemini, model:", model ?? DEFAULT_MODEL, resumeHandle ? "(resuming)" : "(new session)")

    next.addEventListener("open", () => {
      if (socket !== next || ended) {
        try {
          next.close(1000, "client ended")
        } catch {
          // Already gone.
        }
        return
      }
      if (connectTimer !== null) {
        clearTimeout(connectTimer)
        connectTimer = null
      }
      const setup: Record<string, unknown> = {
        model: `models/${model ?? DEFAULT_MODEL}`,
        generationConfig: {
          responseModalities: ["AUDIO"],
          ...(voice ? { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } } : {}),
          // "minimal" is the fast default; the deeper levels reason in the
          // background while it keeps talking.
          ...(thinking && thinking !== "minimal"
            ? { thinkingConfig: { thinkingLevel: thinking.toUpperCase() } }
            : {}),
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        // Compress the context window so a long call is not ended by length.
        // Capped (cost): history past the trigger is dropped down to the target.
        contextWindowCompression: {
          triggerTokens: (options.compression ?? GEMINI_COMPRESSION).triggerTokens,
          slidingWindow: { targetTokens: (options.compression ?? GEMINI_COMPRESSION).targetTokens },
        },
        // Patient by default for long spoken turns; snappy matches the Hermes plugin.
        // Push-to-talk turns the server's detection off: the caller frames each turn.
        realtimeInputConfig: realtimeInputConfig(options.turnMode, options.turnTaking),
      }
      if (systemPrompt && !resumeHandle) setup.systemInstruction = { parts: [{ text: systemPrompt }] }
      // Ask for resumption handles from the first connect, and hand the latest
      // back when rejoining so the conversation continues instead of starting over.
      setup.sessionResumption = resumeHandle ? { handle: resumeHandle } : {}
      const declarations = tools.map((tool) => toDeclaration(tool, allowBlocking))
      if (sentience) {
        // The five core voice tools join the setup in Gemini's dialect. A
        // same-named adapter declaration (its own `look`) is replaced, so
        // the socket never carries two declarations for one function.
        const byName = new Map<string, Record<string, unknown>>(declarations.map((d) => [String(d.name), d]))
        for (const declaration of sentience.geminiDeclarations(allowBlocking)) {
          byName.set(declaration.name, declaration as unknown as Record<string, unknown>)
        }
        declarations.length = 0
        declarations.push(...byName.values())
      }
      const toolBlock: Record<string, unknown>[] = []
      if (declarations.length > 0) toolBlock.push({ functionDeclarations: declarations })
      // Google Search grounding is a built-in tool, declared beside ours.
      if (search) toolBlock.push({ googleSearch: {} })
      if (toolBlock.length > 0) setup.tools = toolBlock
      next.send(JSON.stringify({ setup }))
    })

    next.addEventListener("message", (event) => {
      // The retiring socket keeps delivering its reply until the new one is ready.
      if ((socket !== next && draining !== next) || ended) return
      let text: string
      if (typeof event.data === "string") {
        text = event.data
      } else if (event.data instanceof ArrayBuffer) {
        // Gemini sends JSON in binary frames. `Buffer` does not exist in the
        // window, so decode with the platform's own TextDecoder.
        text = new TextDecoder().decode(event.data)
      } else {
        return
      }
      try {
        handleMessage(text, next)
      } catch {
        // Malformed frames must not escape the socket loop.
      }
    })

    next.addEventListener("close", (event) => {
      if (draining === next) draining = null
      if (socket !== next) return
      log("socket closed, code:", event.code, "reason:", event.reason || "(none)", "after", Date.now() - callStartedAt, "ms")
      socket = null
      ready = false
      rotating = false
      stopFrames()
      stopDiscarding()
      replyEnded = true
      if (ended) return
      // Background results the model may not have taken in yet go out again
      // on the next session, so a job's result cannot be lost in a drop.
      for (const [id, held] of unackedResults) {
        if (!heldResults.some((entry) => entry.id === id)) heldResults.push({ id, name: held.name, output: held.output, redeliver: true })
      }
      unackedResults.clear()
      // A result whose telling never finished goes out again on the next session.
      if (reportsInFlight.length > 0) {
        reports.unshift(...reportsInFlight)
        reportsInFlight = []
      }
      turnSentOn = null
      // A used-up quota fails the same way on every attempt and a redial only
      // burns time: stop with a clear message, and keep the resumption handle so
      // a later call can still pick the conversation up.
      if (isQuotaClose(event.reason || "")) {
        log("quota close, not rejoining:", event.code)
        emit({ type: "failure", failure: { kind: "gemini_quota", message: describeClose(event.code, event.reason || "") } })
        setPhase("failed")
        return
      }
      // A refused key or permission is the same on every attempt: stop with a
      // clear message and keep the handle, exactly like a used-up quota.
      if (isAuthClose(event.code, event.reason || "")) {
        log("auth close, not rejoining:", event.code)
        emit({ type: "failure", failure: { kind: "gemini_auth", message: describeClose(event.code, event.reason || "") } })
        setPhase("failed")
        return
      }
      // A wrong key, a used-up quota or a rejected setup fails the same way on
      // every attempt; say so at once instead of rejoining forty times.
      if (isFatalClose(event.code, event.reason || "") && resumeHandle !== null && !triedFresh && refreshToken !== undefined) {
        // A stale resumption handle is rejected the same way; try once as a new
        // session (the recap still carries the conversation) before giving up.
        triedFresh = true
        resumeHandle = null
        log("close", event.code, "with a resumption handle; retrying once as a fresh session")
      } else if (isFatalClose(event.code, event.reason || "")) {
        log("fatal close, not rejoining:", event.code)
        emit({ type: "failure", failure: { kind: "gemini_close", message: describeClose(event.code, event.reason || "") } })
        setPhase("failed")
        return
      }
      // Gemini closes these sessions after several minutes with an internal
      // error. The conversation survives through the resumption handle, so
      // rejoining is nearly free — keep doing it rather than dropping the call.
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
              if (typeof fresh === "string" && fresh.length > 0) currentToken = fresh
            } catch {
              // Fall back to the original token; the retry may still work.
            }
            if (ended || gen !== dialGen) return
            connect()
          })()
        }, RECONNECT_DELAY_MS)
        return
      }
      emit({
        type: "failure",
        failure: {
          kind: "connection_closed",
          message: describeClose(event.code, event.reason || ""),
        },
      })
      setPhase("failed")
    })

    next.addEventListener("error", () => {
      // Browsers follow this with a close event, where recovery is handled.
    })

    connectTimer = setTimeout(() => {
      connectTimer = null
      if (socket !== next || ended) return
      try {
        next.close()
      } catch {
        // The close handler runs if the socket ever existed.
      }
    }, CONNECT_TIMEOUT_MS)
  }

  setPhase("connecting")
  connect()

  if (signal !== undefined) {
    if (signal.aborted) end()
    else signal.addEventListener("abort", end, { once: true })
  }

  function sendAudio(base64: string): void {
    if (ended || muted || base64.length === 0) return
    if (ptt) {
      pttAudio(base64)
      return
    }
    if (!ready) {
      if (pendingAudio.length >= MAX_PENDING_AUDIO) pendingAudio.shift()
      pendingAudio.push(base64)
      return
    }
    send({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: base64 } } })
  }

  /**
   * Marks the end of the caller's turn. Without this the server keeps waiting
   * for more speech, and a short question gets no answer at all.
   */
  function endTurn(): void {
    // Push-to-talk ends turns with activityEnd; audioStreamEnd is never sent there.
    if (ended || !ready || ptt) return
    send({ realtimeInput: { audioStreamEnd: true } })
  }

  function say(text: string): void {
    if (ended) return
    const trimmed = text.trim()
    if (trimmed.length === 0) return
    send({
      clientContent: {
        turns: [{ role: "user", parts: [{ text: trimmed.slice(0, SAY_MAX_CHARS) }] }],
        turnComplete: true,
      },
    })
  }

  /** Narration older than this is stale ("still working" after it finished), so it is dropped. */
  const ANNOUNCE_MAX_WAIT_MS = 30_000

  function busy(): boolean {
    return activity === "speaking" || activity === "user" || activity === "thinking" || blockingRunning > 0 || discardingReply || holdState !== "idle"
  }

  function announce(text: string): boolean {
    if (ended) return false
    const trimmed = text.trim()
    if (trimmed.length === 0) return false
    // Never over a reply, the caller, or a tool the model is waiting on: it
    // waits for the turn to end instead, and is spoken then.
    if (!ready || busy()) {
      heldAnnouncements.push({ text: trimmed, at: Date.now() })
      if (heldAnnouncements.length > 3) heldAnnouncements.shift()
      return true
    }
    sendAnnouncement(trimmed)
    return true
  }

  /** Speaks the newest held line once the caller and the model are both done. */
  function flushAnnouncements(): void {
    if (ended || !ready || busy() || heldAnnouncements.length === 0) return
    const now = Date.now()
    const fresh = heldAnnouncements.splice(0, heldAnnouncements.length).filter((held) => now - held.at <= ANNOUNCE_MAX_WAIT_MS)
    if (fresh.length === 0) return
    sendAnnouncement(fresh.map((held) => held.text).join(" "))
  }

  function sendAnnouncement(trimmed: string): void {
    send({
      clientContent: {
        turns: [
          {
            role: "user",
            parts: [
              {
                text: `[App narration, not the developer speaking. Do not answer it or add anything.] Say exactly this, word for word, then stop: "${trimmed.slice(0, SAY_MAX_CHARS)}"`,
              },
            ],
          },
        ],
        turnComplete: true,
      },
    })
  }

  function stopDiscarding(): void {
    discardingReply = false
  }

  /**
   * The caller talked over the reply (detected locally, before the server's
   * VAD). Gemini is told at once: content sent mid-reply interrupts the
   * current generation, and the note asks for no answer. The rest of that
   * reply's audio is thrown away until the server ends that reply, so it can
   * neither resume playing nor re-trigger the detector through the speakers.
   */
  function bargeIn(): boolean {
    if (ended || !ready || activity !== "speaking" || discardingReply) return false
    const now = Date.now()
    if (now - lastBargeInAt < 1_500) return false
    lastBargeInAt = now
    // Thrown away until the server ends that reply (interrupted, turnComplete,
    // generationComplete) or the model acts on a new turn (a tool call). No
    // timer: a time-based release would replay the rest of the old reply.
    discardingReply = true
    finishAssistant()
    setActivity("user")
    send({
      clientContent: {
        turns: [{ role: "user", parts: [{ text: "[App note: the developer started talking over you. Stop and listen; do not answer this note.]" }] }],
        turnComplete: false,
      },
    })
    log("local barge-in: interrupted the reply")
    return true
  }

  /** Sends the notes held during a reply, as one block, once the model is idle. */
  function flushNotes(): void {
    if (heldNotes.length === 0 || ended || !ready || busy()) return
    const text = heldNotes.splice(0, heldNotes.length).join("\n\n").slice(0, 4000)
    send({ clientContent: { turns: [{ role: "user", parts: [{ text }] }] } })
  }

  function mute(value: boolean): void {
    muted = value
  }

  /** Voice and speed are chosen at session start; changing them needs a reset. */
  function applyVoice(): void {
    // Deliberately empty: the next call picks up a new voice.
  }

  function note(text: string): void {
    if (ended) return
    const trimmed = text.trim()
    if (trimmed.length === 0) return
    // `clientContent` with no turnComplete adds context without demanding a reply.
    // Sent mid-reply it can cut the reply off, so it waits for the turn to end.
    // Also held while a tool is in flight or the model is thinking.
    if (!ready || busy()) {
      heldNotes.push(trimmed.slice(0, 4000))
      if (heldNotes.length > 8) heldNotes.shift()
      return
    }
    send({ clientContent: { turns: [{ role: "user", parts: [{ text: trimmed.slice(0, 4000) }] }] } })
  }

  // ---- Push-to-talk ---------------------------------------------------------

  function sendFrame(data: string): void {
    send({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data } } })
  }

  /** Opens the turn on the current socket: activityStart, then everything held so far. */
  function openTurnOnSocket(): void {
    if (!ready || socket === null) return
    send({ realtimeInput: { activityStart: {} } })
    for (const frame of turnFrames) sendFrame(frame)
    turnSentOn = socket
  }

  function pttAudio(base64: string): void {
    if (holdState === "idle" || holdState === "closing") {
      // Kept locally only, never sent: the moment before a press.
      preRoll.push(base64)
      if (preRoll.length > PTT_PRE_ROLL_FRAMES) preRoll.shift()
      return
    }
    turnFrames.push(base64)
    if (turnFrames.length > PTT_MAX_TURN_FRAMES) turnFrames.shift()
    if (holdState === "pending" || !ready) return
    if (turnSentOn !== socket) openTurnOnSocket()
    else sendFrame(base64)
  }

  /** A press: cuts the reply now, and starts a turn that opens once it outlasts a tap. */
  function pttPress(): void {
    if (ended || muted || !ptt || holdState === "pending" || holdState === "open") return
    if (holdState === "tail" || holdState === "closing") closeTurn()
    lastBusyAt = Date.now()
    if (parked) wake()
    // The previous turn's words are settled before a new turn begins.
    finishUser()
    if (activity === "speaking" && !discardingReply) {
      // Thrown away until the server ends that reply; activityStart interrupts it there.
      discardingReply = true
      finishAssistant()
    }
    clearReplyWait()
    holdState = "pending"
    turnFrames = preRoll.splice(0, preRoll.length)
    turnSentOn = null
    setActivity("user")
    if (minTurnTimer !== null) clearTimeout(minTurnTimer)
    minTurnTimer = setTimeout(() => {
      minTurnTimer = null
      if (ended || holdState !== "pending") return
      holdState = "open"
      openTurnOnSocket()
    }, PTT_MIN_TURN_MS)
  }

  /** A release: the tail keeps flowing for a moment, then activityEnd asks for the answer. */
  function pttRelease(): void {
    if (!ptt || (holdState !== "pending" && holdState !== "open")) return
    lastBusyAt = Date.now()
    if (minTurnTimer !== null) {
      clearTimeout(minTurnTimer)
      minTurnTimer = null
    }
    if (holdState === "pending") {
      // A tap: nothing was sent, nothing is asked. (A tap over a reply still stopped it.)
      holdState = "idle"
      turnFrames = []
      setActivity(discardingReply ? "user" : "quiet")
      if (!discardingReply) {
        flushNotes()
        flushAnnouncements()
        flushReports()
      }
      return
    }
    holdState = "tail"
    lastUserAt = Date.now()
    awaitingReply = true
    setActivity("thinking")
    tailTimer = setTimeout(() => {
      tailTimer = null
      closeTurn()
    }, PTT_TAIL_MS)
  }

  /** Sends activityEnd (opening the turn on this socket first if a switch-over lost it). */
  function closeTurn(): void {
    if (tailTimer !== null) {
      clearTimeout(tailTimer)
      tailTimer = null
    }
    if (holdState !== "tail" && holdState !== "closing") return
    if (!ready || socket === null) {
      // Not connected: the whole turn goes out once the socket is back.
      holdState = "closing"
      return
    }
    if (turnSentOn !== socket) openTurnOnSocket()
    send({ realtimeInput: { activityEnd: {} } })
    holdState = "idle"
    turnFrames = []
    turnSentOn = null
    armReplyWait()
  }

  /** A new socket is ready: a turn in progress is replayed onto it (activityStart and every frame). */
  function resumeTurn(): void {
    turnSentOn = null
    if (holdState === "open" || holdState === "tail") openTurnOnSocket()
    else if (holdState === "closing") {
      holdState = "tail"
      closeTurn()
    }
  }

  function armReplyWait(): void {
    clearReplyWait()
    replyWaitTimer = setTimeout(() => {
      replyWaitTimer = null
      // No answer at all (an empty turn): stop showing "thinking" so held lines can go.
      if (ended || activity !== "thinking" || blockingRunning > 0 || pendingTools.size > 0) return
      log("no reply to a push-to-talk turn after", REPLY_WAIT_MS, "ms")
      setActivity("quiet")
      flushNotes()
      flushAnnouncements()
      flushReports()
    }, REPLY_WAIT_MS)
  }

  function clearReplyWait(): void {
    if (replyWaitTimer !== null) {
      clearTimeout(replyWaitTimer)
      replyWaitTimer = null
    }
  }

  // ---- Idle hang-up (push-to-talk) ----------------------------------------

  function notifyParked(value: boolean): void {
    if (!options.onParked) return
    try {
      options.onParked(value)
    } catch {
      // A window handler must not break the call.
    }
  }

  function checkIdle(): void {
    if (ended || parked || !ptt || idleHangupMs <= 0 || !ready || rotating) return
    if (busy() || pendingTools.size > 0 || heldResults.length > 0 || reports.length > 0 || reportsInFlight.length > 0) return
    if (heldAnnouncements.length > 0 || heldNotes.length > 0 || unackedResults.size > 0) return
    const idleFor = Date.now() - lastBusyAt
    if (idleFor < idleHangupMs) return
    parked = true
    log("idle hang-up after", idleFor, "ms idle; the next press redials and resumes")
    const old = socket
    // Detached first, so its close is not taken for a drop.
    socket = null
    ready = false
    stopFrames()
    try {
      old?.close(1000, "idle")
    } catch {
      // Already closed.
    }
    notifyParked(true)
  }

  /** Redials after an idle hang-up; the conversation resumes through the handle. */
  function wake(): void {
    if (!parked || ended) return
    parked = false
    wakingFromIdle = true
    notifyParked(false)
    rejoinStartedAt = Date.now()
    const gen = ++dialGen
    log("redial after idle hang-up")
    void (async () => {
      if (refreshToken) {
        try {
          const fresh = await refreshToken()
          if (typeof fresh === "string" && fresh.length > 0) currentToken = fresh
        } catch {
          // Try the old token; the close handler reports a refusal.
        }
      }
      if (ended || gen !== dialGen) return
      connect()
    })()
  }

  if (ptt && idleHangupMs > 0) idleTimer = setInterval(checkIdle, Math.min(IDLE_CHECK_MS, Math.max(50, Math.round(idleHangupMs / 4))))

  // ---- Results for the caller (never dropped) -----------------------------

  function report(text: string): void {
    if (ended) return
    const trimmed = text.trim()
    if (trimmed.length === 0) return
    reports.push(trimmed.slice(0, 3000))
    lastBusyAt = Date.now()
    if (parked) {
      wake()
      return
    }
    flushReports()
  }

  /** Tells every waiting result in one turn, once Gemini and the caller are both idle. */
  function flushReports(): void {
    if (ended || !ready || busy() || reports.length === 0 || reportsInFlight.length > 0) return
    const batch = reports.splice(0, reports.length)
    reportsInFlight = batch
    const body = batch.length === 1 ? batch[0] : batch.map((text, i) => `${i + 1}. ${text}`).join("\n")
    send({
      clientContent: {
        turns: [
          {
            role: "user",
            parts: [
              {
                text: `[App result, not the developer speaking] ${batch.length === 1 ? "A background result just came back" : `${batch.length} background results just came back`}. Tell the developer what ${batch.length === 1 ? "it" : "each one"} found in plain words, one or two short sentences each, then stop.\n\n${body.slice(0, 6000)}`,
              },
            ],
          },
        ],
        turnComplete: true,
      },
    })
    setActivity("thinking")
    armReplyWait()
  }

  function end(): void {
    if (ended) return
    ended = true
    ready = false
    stopFrames()
    if (connectTimer !== null) {
      clearTimeout(connectTimer)
      connectTimer = null
    }
    stopDiscarding()
    for (const timer of [minTurnTimer, tailTimer, replyWaitTimer]) if (timer !== null) clearTimeout(timer)
    minTurnTimer = tailTimer = replyWaitTimer = null
    if (idleTimer !== null) clearInterval(idleTimer)
    idleTimer = null
    holdState = "idle"
    finishUser()
    setPhase("ending")
    setActivity("quiet")
    const target = socket
    socket = null
    const retiring = draining
    draining = null
    try {
      target?.close(1000, "client ended")
      retiring?.close(1000, "client ended")
    } catch {
      // Already closed.
    }
    log("call ended after", Date.now() - callStartedAt, "ms with", rejoins, "rejoins")
    setPhase("idle")
  }

  return {
    sendAudio,
    endTurn,
    say,
    announce,
    bargeIn,
    replyId: () => replySeq,
    mute,
    applyVoice,
    note,
    conversationId: () => conversationId,
    resumeHandle: () => resumeHandle,
    pttPress,
    pttRelease,
    holding: () => holdState === "pending" || holdState === "open",
    report,
    pendingReports: () => [...reportsInFlight, ...reports],
    idleParked: () => parked,
    end,
  }
}
