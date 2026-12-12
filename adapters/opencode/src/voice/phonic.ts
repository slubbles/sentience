import {
  DEFAULT_TOOL_TIMEOUT_MS,
  FRAME_BYTES,
  FRAME_MS,
  INPUT_FORMAT,
  MAX_CHUNK_BYTES,
  MAX_TOOL_TIMEOUT_MS,
  MIN_TOOL_TIMEOUT_MS,
  OUTPUT_FORMAT,
  PHONIC_WS_URL,
  SAY_MAX_CHARS,
  type AudioFormat,
  type CallActivity,
  type CallPhase,
  type InlineTool,
  type InlineWebSocketTool,
  type PhonicEvent,
  type ToolCall,
} from "./protocol"

export type ToolHandler = (call: ToolCall) => Promise<unknown>

export interface StartCallOptions {
  token: string
  /**
   * Mints a fresh session token for the single reconnect attempt. Optional: when
   * absent, or when it rejects, the reconnect falls back to `token`.
   */
  refreshToken?: () => Promise<string>
  /** Resume a conversation the server still holds (about 30 seconds after a drop). */
  resumeConversationId?: string
  /** Phonic agent selector sent in `config.agent` (the API calls it "name"). */
  agent: string
  /**
   * Full system prompt for this conversation, overriding the stored agent
   * prompt. Used to append remembered facts without PATCHing the shared agent.
   */
  systemPrompt?: string
  /**
   * Opening line for a fresh conversation, spoken by Phonic word for word
   * (`config.welcome_message`). Absent: the agent's own stored welcome plays.
   * Not used when a dropped call reconnects, since no config is sent then.
   */
  greeting?: string
  tools: InlineTool[]
  handlers: {
    onAudio(base64: string): void
    onEvent(event: PhonicEvent): void
    onTool(call: ToolCall): Promise<unknown>
  }
  signal?: AbortSignal
}

export interface CallHandle {
  sendAudio(base64: string): void
  say(text: string): void
  mute(muted: boolean): void
  applyVoice(voice: string, speed: number): void
  /** Adds a system message to the live conversation's context. */
  note(text: string): void
  conversationId(): string | null
  end(): void
}

type ClientMessage =
  | {
      type: "config"
      agent: string
      project: "main"
      input_format: AudioFormat
      output_format: AudioFormat
      tools: InlineWebSocketTool[]
      system_prompt?: string
      welcome_message?: string
      generate_welcome_message?: boolean
    }
  | { type: "audio_chunk"; audio: string }
  | { type: "say"; text: string; interruptible: boolean }
  | { type: "add_system_message"; system_message: string }
  | { type: "tool_call_output"; tool_call_id: string; output: unknown }
  | {
      type: "reset"
      config: {
        agent: string
        project: "main"
        input_format: AudioFormat
        output_format: AudioFormat
        tools: InlineWebSocketTool[]
        system_prompt?: string
        voice_id: string
        audio_speed: number
      }
    }

const CONNECT_TIMEOUT_MS = 15_000
const RECONNECT_DELAY_MS = 500
/**
 * Network drops a call rides out. It used to be one per call, and the resume
 * fallback at the start of a call spent that one, so the next blip anywhere in
 * the call ended it. Now: up to three tries in a row (Phonic holds the
 * conversation about 30 s), the count resets once a reconnect has carried
 * traffic, and a hard cap stops a flapping link from looping forever.
 */
const RECONNECT_DELAYS_MS = [RECONNECT_DELAY_MS, 1_500, 4_000]
const MAX_RECONNECTS_PER_CALL = 12
const TOKEN_REFRESH_TIMEOUT_MS = 3_000
const ASSISTANT_END_GRACE_MS = 2_000
const MAX_PENDING_FRAMES = 100
const TOOL_ERROR_OUTPUT = "The tool failed. Tell the user it did not work."
const TOOL_TIMEOUT_OUTPUT = "That took too long. Tell the user to try again."

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function isWireTool(tool: InlineTool): tool is InlineWebSocketTool {
  return "type" in tool && tool.type === "custom_websocket"
}

function clampToolTimeout(value: number | undefined): number {
  const timeout = value ?? DEFAULT_TOOL_TIMEOUT_MS
  if (!Number.isFinite(timeout)) return DEFAULT_TOOL_TIMEOUT_MS
  return Math.min(MAX_TOOL_TIMEOUT_MS, Math.max(MIN_TOOL_TIMEOUT_MS, timeout))
}

function toolName(tool: InlineTool): string {
  return isWireTool(tool) ? tool.tool_schema.function.name : tool.name
}

function toolTimeout(tool: InlineTool): number {
  return clampToolTimeout(
    isWireTool(tool) ? tool.tool_call_output_timeout_ms : tool.timeoutMs,
  )
}

function toWireTool(tool: InlineTool): InlineWebSocketTool {
  if (isWireTool(tool)) return tool
  return {
    type: "custom_websocket",
    tool_schema: {
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        strict: true,
      },
    },
    execution_mode: "sync",
    tool_call_output_timeout_ms: clampToolTimeout(tool.timeoutMs),
    require_speech_before_tool_call: tool.speechBefore ?? false,
  }
}

function decodedByteLength(base64: string): number {
  if (base64.length === 0) return 0
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0
  return Math.floor((base64.length * 3) / 4) - padding
}

function base64ToBytes(base64: string): Uint8Array | null {
  let binary: string
  try {
    binary = atob(base64)
  } catch {
    return null
  }
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ""
  const step = 0x8000
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...Array.from(bytes.subarray(i, i + step)))
  }
  return btoa(binary)
}

/** One 20 ms PCM16 frame of silence, used to hold the socket open while muted. */
const SILENCE_FRAME = bytesToBase64(new Uint8Array(FRAME_BYTES))

/** Split an oversized frame on an even byte boundary so PCM16 stays aligned. */
function splitFrames(base64: string): string[] {
  if (decodedByteLength(base64) <= MAX_CHUNK_BYTES) return [base64]
  const bytes = base64ToBytes(base64)
  if (bytes === null || bytes.length === 0) return []
  const frames: string[] = []
  for (let offset = 0; offset < bytes.length; offset += MAX_CHUNK_BYTES) {
    const end = Math.min(offset + MAX_CHUNK_BYTES, bytes.length)
    const evenEnd = end - ((end - offset) % 2)
    if (evenEnd <= offset) break
    frames.push(bytesToBase64(bytes.subarray(offset, evenEnd)))
  }
  return frames
}

export function startCall(options: StartCallOptions): CallHandle {
  const { token, refreshToken, resumeConversationId, agent, systemPrompt, greeting, tools, handlers, signal } = options

  /** Diagnostics land in the app's renderer log; never log tokens or audio. */
  const debug = (...args: unknown[]) => {
    try {
      console.log("[phonic-voice]", ...args)
    } catch {
      // Logging must never break a call.
    }
  }

  /** Token used for the current (and any reconnect) URL; never logged. */
  let sessionToken = token
  let socket: WebSocket | null = null
  let phase: CallPhase = "idle"
  let activity: CallActivity = "quiet"
  let ready = false
  let ended = false
  /** Reconnect tries since the socket last carried traffic. */
  let reconnectsInRow = 0
  let reconnectsTotal = 0
  /** The one fresh start allowed after Phonic forgot the conversation (4800). */
  let freshStartUsed = false
  let muted = false
  let conversationId: string | null = null
  let assistantText = ""
  let lastPartialAt = 0
  let partialTimer: ReturnType<typeof setTimeout> | undefined
  /** User speech arrives as one small final per word; join it into an utterance. */
  let userText = ""
  let userTimer: ReturnType<typeof setTimeout> | undefined
  /** The caller's last settled line, so a mid-sentence pause can extend it. */
  let settledUserText = ""
  let settledUserAt = 0
  let continuing = false
  let assistantReplied = false
  /**
   * When the previous audio chunk arrived. Comparing this with the player's own
   * gaps is what tells a stalled Phonic stream apart from a stalled main thread.
   */
  let lastAudioAt = 0
  let lastArrivalLog = 0
  let connectTimer: ReturnType<typeof setTimeout> | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let endTimer: ReturnType<typeof setTimeout> | null = null
  let muteTimer: ReturnType<typeof setInterval> | null = null
  const pendingAudio: string[] = []
  const interruptedTools = new Set<string>()

  const toolTimeouts = new Map<string, number>()
  for (const tool of tools) {
    toolTimeouts.set(toolName(tool), toolTimeout(tool))
  }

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

  function isOpen(): boolean {
    return socket !== null && socket.readyState === WebSocket.OPEN
  }

  function send(message: ClientMessage): void {
    const target = socket
    if (target === null || target.readyState !== WebSocket.OPEN) return
    try {
      target.send(JSON.stringify(message))
    } catch {
      // The close handler reports the loss.
    }
  }

  function buildUrl(reconnect: boolean): string {
    const params = new URLSearchParams()
    params.set("session_token", sessionToken)
    // Phonic resumes the original conversation when this is set; the server
    // holds it for about 30 seconds after a drop.
    if (reconnect && conversationId !== null) {
      params.set("reconnect_conv_id", conversationId)
    }
    return `${PHONIC_WS_URL}?${params.toString()}`
  }

  function clearConnectTimer(): void {
    if (connectTimer !== null) {
      clearTimeout(connectTimer)
      connectTimer = null
    }
  }

  function clearEndTimer(): void {
    if (endTimer !== null) {
      clearTimeout(endTimer)
      endTimer = null
    }
  }

  function stopMuteTimer(): void {
    if (muteTimer !== null) {
      clearInterval(muteTimer)
      muteTimer = null
    }
  }

  function startMuteTimer(): void {
    if (muteTimer !== null) return
    // Phonic closes a silent socket after websocket_timeout_sec, so a normal
    // mute substitutes silence for the mic instead of going completely quiet.
    muteTimer = setInterval(() => {
      if (ended || !muted || !ready || !isOpen()) return
      transmit(SILENCE_FRAME)
    }, FRAME_MS)
  }

  function fail(kind: string, message: string): void {
    if (ended) return
    ended = true
    ready = false
    pendingAudio.length = 0
    interruptedTools.clear()
    clearConnectTimer()
    clearEndTimer()
    stopMuteTimer()
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    emit({ type: "failure", failure: { kind, message } })
    setPhase("failed")
  }

  function transmit(audio: string): void {
    send({ type: "audio_chunk", audio })
  }

  function flushAudio(): void {
    if (!ready) return
    while (pendingAudio.length > 0 && isOpen()) {
      const frame = pendingAudio.shift()
      if (frame !== undefined) transmit(frame)
    }
    if (!isOpen()) pendingAudio.length = 0
  }

  function queueAudio(frame: string): void {
    if (pendingAudio.length >= MAX_PENDING_FRAMES) pendingAudio.shift()
    pendingAudio.push(frame)
  }

  /** Partials are coalesced: Phonic sends a text fragment per audio chunk. */
  const PARTIAL_MS = 120

  /** The caller's finals arrive per word; wait this long before settling a line. */
  const USER_FLUSH_MS = 1_200

  /**
   * A pause this short is the same sentence, not a new one. Phonic transcribes
   * without punctuation, so a mid-sentence breath used to settle a line and
   * push the rest into a second bubble.
   */
  const USER_CONTINUE_MS = 4_000

  function emitPartial(): void {
    emit({
      type: "transcript",
      transcript: { role: "assistant", text: assistantText, final: false },
    })
    lastPartialAt = Date.now()
  }

  function appendAssistantText(delta: string): void {
    if (delta.length === 0) return
    assistantText += delta
    // One repaint per PARTIAL_MS at most: Phonic sends a fragment every audio
    // chunk, and re-rendering the caption list 50 times a second starves the
    // same main thread that feeds and plays the audio.
    if (partialTimer !== undefined) return
    const wait = Math.max(0, PARTIAL_MS - (Date.now() - lastPartialAt))
    partialTimer = setTimeout(() => {
      partialTimer = undefined
      if (assistantText.trim().length > 0) emitPartial()
    }, wait)
  }

  /**
   * Settles the assistant's line. Phonic reports what was actually spoken when
   * the caller interrupts, so the unspoken tail of the reply is dropped rather
   * than shown as if it had been said.
   */
  function finishAssistant(fallback?: string): void {
    if (partialTimer !== undefined) {
      clearTimeout(partialTimer)
      partialTimer = undefined
    }
    const pending = assistantText
    assistantText = ""
    const text = (pending.trim().length > 0 ? pending : (fallback ?? "")).trim()
    if (text.length === 0) {
      // A partial that never became speech (an interruption at once) is cleared.
      if (pending.length > 0) {
        emit({
          type: "transcript",
          transcript: { role: "assistant", text: "", final: true },
        })
      }
      return
    }
    emit({
      type: "transcript",
      transcript: { role: "assistant", text, final: true },
    })
    // From here the caller's next words are a new turn, never a continuation.
    assistantReplied = true
  }

  function flushUser(): void {
    if (userTimer !== undefined) {
      clearTimeout(userTimer)
      userTimer = undefined
    }
    const text = userText.trim()
    userText = ""
    if (text.length === 0) return
    emit({
      type: "transcript",
      transcript: { role: "user", text, final: true, ...(continuing ? { replace: true } : {}) },
    })
    settledUserText = text
    settledUserAt = Date.now()
    continuing = false
  }

  /**
   * Phonic emits the caller's words one at a time. Buffer them and show a
   * growing partial, then settle on one final line per utterance so captions
   * and the saved transcript read as sentences, not single words.
   */
  function appendUserText(text: string): void {
    const piece = text.trim()
    if (piece.length === 0) return
    if (userText.length === 0) {
      // A pause inside one sentence must not split the caption in two: keep the
      // settled line and grow it, as long as the assistant has not answered.
      const mergeable =
        settledUserText.length > 0 &&
        !assistantReplied &&
        Date.now() - settledUserAt < USER_CONTINUE_MS
      if (mergeable) {
        userText = settledUserText
        continuing = true
      } else {
        continuing = false
        assistantReplied = false
      }
    }
    userText = userText.length > 0 ? `${userText} ${piece}` : piece
    emit({
      type: "transcript",
      transcript: { role: "user", text: userText, final: false, ...(continuing ? { replace: true } : {}) },
    })
    if (userTimer !== undefined) clearTimeout(userTimer)
    userTimer = setTimeout(() => {
      userTimer = undefined
      flushUser()
    }, USER_FLUSH_MS)
  }

  /**
   * Redeem the optional `refreshToken` hook for the single reconnect attempt.
   * Resolves to a usable token, or null when there is no hook, it rejects, it
   * returns nothing usable, or it takes too long. Never throws: a failed refresh
   * must not escape the socket loop.
   */
  async function freshToken(): Promise<string | null> {
    if (refreshToken === undefined) return null
    let timer: ReturnType<typeof setTimeout> | null = null
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), TOKEN_REFRESH_TIMEOUT_MS)
    })
    try {
      const minted = Promise.resolve()
        .then(() => refreshToken())
        .then((value) =>
          typeof value === "string" && value.length > 0 ? value : null,
        )
        .catch(() => null)
      return await Promise.race([minted, deadline])
    } catch {
      return null
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  /** Refresh the token when possible, then dial the reconnect URL. */
  async function attemptReconnect(): Promise<void> {
    if (ended) return
    try {
      const minted = await freshToken()
      if (minted !== null) sessionToken = minted
    } catch {
      // Keep the original token when the refresh fails.
    }
    try {
      if (ended) return
      setPhase("reconnecting")
      connect(true)
    } catch {
      fail("connection_failed", "Could not reopen the voice connection.")
    }
  }

  function scheduleEnd(): void {
    if (endTimer !== null || ended) return
    setPhase("ending")
    endTimer = setTimeout(() => {
      endTimer = null
      end()
    }, ASSISTANT_END_GRACE_MS)
  }

  async function runTool(call: ToolCall): Promise<void> {
    emit({ type: "tool", call })
    setActivity("thinking")

    const timeout = toolTimeouts.get(call.name) ?? DEFAULT_TOOL_TIMEOUT_MS
    // Answer a hair before Phonic's own deadline so the call is never orphaned.
    const localTimeout = Math.max(MIN_TOOL_TIMEOUT_MS, timeout - 500)
    const TIMEOUT = Symbol("tool-timeout")
    let timer: ReturnType<typeof setTimeout> | null = null
    const timeoutPromise = new Promise<typeof TIMEOUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMEOUT), localTimeout)
    })

    const work: Promise<unknown> = Promise.resolve()
      .then(() => handlers.onTool(call))
      .catch(() => TOOL_ERROR_OUTPUT)

    let output: unknown
    try {
      const result = await Promise.race([work, timeoutPromise])
      output = result === TIMEOUT ? TOOL_TIMEOUT_OUTPUT : result
    } catch {
      output = TOOL_ERROR_OUTPUT
    } finally {
      if (timer !== null) clearTimeout(timer)
    }

    if (ended || socket === null) return
    if (interruptedTools.delete(call.id)) return
    send({
      type: "tool_call_output",
      tool_call_id: call.id,
      output: output ?? "Done.",
    })
  }

  function handleMessage(raw: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    if (!isRecord(parsed) || typeof parsed.type !== "string") return
    // `input_text` arrives many times a second; logging it costs main-thread time.
    if (parsed.type !== "audio_chunk" && parsed.type !== "input_text") debug("recv", parsed.type)
    // The link carried traffic again, so the next drop gets a fresh set of tries.
    if (reconnectsInRow > 0 && parsed.type !== "error") reconnectsInRow = 0

    switch (parsed.type) {
      case "conversation_created": {
        if (typeof parsed.conversation_id === "string") {
          conversationId = parsed.conversation_id
        }
        ready = true
        setPhase("live")
        flushAudio()
        break
      }

      case "ready_to_start_conversation":
      case "conversation_reconnected": {
        ready = true
        setPhase("live")
        flushAudio()
        break
      }

      case "audio_chunk": {
        const audio = typeof parsed.audio === "string" ? parsed.audio : ""
        const text = typeof parsed.text === "string" ? parsed.text : ""
        if (audio.length > 0) {
          // A pause this long in the incoming stream is Phonic's own pacing. If
          // the player gapped at the same moment, the gap was theirs, not ours.
          const now = Date.now()
          if (lastAudioAt > 0 && now - lastAudioAt > 200 && now - lastArrivalLog > 1_000) {
            lastArrivalLog = now
            debug("audio arrival gap ms:", now - lastAudioAt)
          }
          lastAudioAt = now
          setActivity("speaking")
          try {
            handlers.onAudio(audio)
          } catch {
            // Keep the socket alive if the player rejects a chunk.
          }
        }
        if (text.length > 0) {
          setActivity("speaking")
          appendAssistantText(text)
        }
        break
      }

      case "input_text": {
        const text = typeof parsed.text === "string" ? parsed.text : ""
        appendUserText(text)
        setActivity("thinking")
        break
      }

      case "input_cancelled": {
        flushUser()
        setActivity("quiet")
        break
      }

      case "user_started_speaking": {
        finishAssistant()
        setActivity("user")
        break
      }

      case "user_finished_speaking": {
        flushUser()
        setActivity("thinking")
        break
      }

      case "assistant_started_speaking": {
        flushUser()
        setActivity("speaking")
        break
      }

      case "assistant_finished_speaking": {
        finishAssistant()
        setActivity("quiet")
        break
      }

      case "interrupted_response": {
        const spoken = typeof parsed.text === "string" ? parsed.text : ""
        flushUser()
        // Prefer the text Phonic says was spoken; keep the partial when it has
        // nothing to add, and let finishAssistant clear an empty one.
        if (spoken.trim().length > 0) assistantText = spoken
        finishAssistant(spoken)
        setActivity("user")
        break
      }

      case "tool_call": {
        const id = typeof parsed.tool_call_id === "string" ? parsed.tool_call_id : ""
        const name = typeof parsed.tool_name === "string" ? parsed.tool_name : ""
        if (id.length === 0 || name.length === 0) break
        const parameters = isRecord(parsed.parameters) ? parsed.parameters : {}
        debug("tool_call", name)
        void runTool({ id, name, parameters })
        break
      }

      case "tool_call_output_processed": {
        if (typeof parsed.tool_call_id === "string") {
          interruptedTools.delete(parsed.tool_call_id)
        }
        setActivity("thinking")
        break
      }

      case "tool_call_interrupted": {
        if (typeof parsed.tool_call_id === "string") {
          interruptedTools.add(parsed.tool_call_id)
        }
        setActivity("thinking")
        break
      }

      case "assistant_chose_not_to_respond": {
        setActivity("quiet")
        break
      }

      case "assistant_ended_conversation": {
        finishAssistant()
        setActivity("quiet")
        scheduleEnd()
        break
      }

      case "error": {
        const detail = isRecord(parsed.error) ? parsed.error : null
        const kind =
          detail !== null && typeof detail.code === "string"
            ? detail.code
            : "api_error"
        const message =
          detail !== null && typeof detail.message === "string"
            ? detail.message.slice(0, 300)
            : "Phonic reported an error."
        debug("error", kind, message)
        emit({ type: "failure", failure: { kind, message } })
        break
      }

      case "warning": {
        break
      }

      default:
        break
    }
  }

  function handleClose(code: number, reason: string): void {
    ready = false

    const recoverable =
      code === 1005 ||
      code === 1006 ||
      code === 1011 ||
      code === 1012 ||
      code === 4506 ||
      (code === 1001 && reason === "restarting")

    if (recoverable) {
      if (conversationId !== null && reconnectsInRow < RECONNECT_DELAYS_MS.length && reconnectsTotal < MAX_RECONNECTS_PER_CALL) {
        const delay = RECONNECT_DELAYS_MS[reconnectsInRow]
        reconnectsInRow += 1
        reconnectsTotal += 1
        debug("reconnecting after close", code, "try", reconnectsInRow, "in", delay, "ms")
        setPhase("reconnecting")
        setActivity("quiet")
        pendingAudio.length = 0
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null
          void attemptReconnect()
        }, delay)
        return
      }
      debug("giving up after close", code, "tries in a row", reconnectsInRow, "total", reconnectsTotal)
      setPhase("reconnecting")
      if (code === 4506) {
        fail("timeout", "The voice connection timed out.")
        return
      }
      fail(
        "connection_lost",
        conversationId === null
          ? "The voice connection dropped before the call started."
          : "The voice connection dropped and could not be restored.",
      )
      return
    }

    switch (code) {
      case 1000:
      case 4001: {
        setPhase("ending")
        break
      }
      case 4500: {
        setPhase("ending")
        emit({
          type: "failure",
          failure: {
            kind: "inactive",
            message: "The call ended because nothing was said for a while.",
          },
        })
        break
      }
      case 4505: {
        setPhase("ending")
        emit({
          type: "failure",
          failure: {
            kind: "time_limit",
            message: "The call ended because it reached the time limit.",
          },
        })
        break
      }
      case 4004: {
        fail("capacity", "Phonic has no capacity right now. Try again shortly.")
        break
      }
      case 4010: {
        fail(
          "concurrency_limit",
          "Too many calls are open. End another call and try again.",
        )
        break
      }
      case 4429: {
        fail("rate_limit", "Too many requests. Wait a moment and try again.")
        break
      }
      case 4800: {
        // A resume that arrived after Phonic stopped holding the conversation.
        // That is not a dead end: the call was fine, only the resume expired, so
        // start a fresh conversation once instead of failing the caller.
        if (!freshStartUsed && conversationId !== null) {
          freshStartUsed = true
          conversationId = null
          debug("conversation expired on the server; starting a fresh one")
          setPhase("reconnecting")
          setActivity("quiet")
          pendingAudio.length = 0
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null
            if (ended) return
            try {
              setPhase("reconnecting")
              connect(false)
            } catch {
              fail("connection_failed", "Could not start a new voice conversation.")
            }
          }, RECONNECT_DELAY_MS)
          return
        }
        fail("session_expired", "The voice session expired.")
        break
      }
      default: {
        if ((code >= 4100 && code <= 4108) || (code >= 4300 && code <= 4323)) {
          const detail = reason.trim().slice(0, 200)
          fail(
            "rejected",
            detail.length > 0
              ? detail
              : "The voice connection was rejected by Phonic.",
          )
        } else {
          fail("connection_closed", `The voice connection closed (${code}).`)
        }
        break
      }
    }

    // Terminal closes stop further traffic; `fail` has already done this for
    // the error paths, and this covers the clean endings above.
    ended = true
    ready = false
    flushUser()
    pendingAudio.length = 0
    interruptedTools.clear()
    clearEndTimer()
    stopMuteTimer()
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }

    // A clean end returns to idle so the window can reset. Failed paths keep
    // their terminal phase.
    if (phase === "ending") setPhase("idle")
  }

  function attach(next: WebSocket, isReconnect: boolean): void {
    next.addEventListener("open", () => {
      if (socket !== next || ended) {
        try {
          next.close(1000, "client ended")
        } catch {
          // Already gone.
        }
        return
      }
      clearConnectTimer()
      debug("open", isReconnect ? "reconnect" : "fresh")
      if (isReconnect) {
        ready = true
        setPhase("live")
        flushAudio()
        return
      }
      try {
        const config: ClientMessage = {
          type: "config",
          agent,
          project: "main",
          input_format: INPUT_FORMAT,
          output_format: OUTPUT_FORMAT,
          tools: tools.map(toWireTool),
          ...(systemPrompt ? { system_prompt: systemPrompt } : {}),
          ...(greeting?.trim() ? { welcome_message: greeting.trim(), generate_welcome_message: false } : {}),
        }
        next.send(JSON.stringify(config))
      } catch {
        fail("config_failed", "The voice call could not be configured.")
        try {
          next.close(1000, "config failed")
        } catch {
          // Already gone.
        }
      }
    })

    next.addEventListener("message", (event) => {
      if (socket !== next || ended) return
      if (typeof event.data !== "string") return
      try {
        handleMessage(event.data)
      } catch {
        // Malformed messages must not escape the socket loop.
      }
    })

    next.addEventListener("close", (event) => {
      if (socket !== next) return
      socket = null
      clearConnectTimer()
      debug("close", event.code, event.reason || "")
      if (ended) return
      handleClose(event.code, event.reason)
    })

    next.addEventListener("error", () => {
      // Browsers follow this with a close event, where recovery is handled.
    })
  }

  function connect(reconnect: boolean): void {
    if (ended) return
    clearConnectTimer()

    let next: WebSocket
    try {
      next = new WebSocket(buildUrl(reconnect))
    } catch {
      fail("connection_failed", "Could not open the voice connection.")
      return
    }

    socket = next
    ready = false
    attach(next, reconnect)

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

  function sendAudio(base64: string): void {
    if (ended || muted || base64.length === 0) return
    const frames = splitFrames(base64)
    if (frames.length === 0) return
    if (!ready || !isOpen()) {
      for (const frame of frames) queueAudio(frame)
      return
    }
    for (const frame of frames) transmit(frame)
  }

  function say(text: string): void {
    if (ended) return
    const trimmed = text.trim()
    if (trimmed.length === 0) return
    send({
      type: "say",
      text: trimmed.slice(0, SAY_MAX_CHARS),
      interruptible: true,
    })
  }

  /**
   * Puts facts into the conversation itself, rather than leaving them inside a
   * tool result the model may summarise away three turns later. Used when the
   * call moves onto another session, so the voice and the session stay one mind.
   */
  function note(text: string): void {
    if (ended) return
    const trimmed = text.trim()
    if (trimmed.length === 0) return
    send({ type: "add_system_message", system_message: trimmed.slice(0, 4000) })
  }

  /**
   * Phonic's `mute`/`unmute` messages are push-to-talk controls, not a normal
   * mute. A normal mute stops forwarding the mic and substitutes silence so
   * the socket does not hit Phonic's inactivity timeout.
   */
  function mute(value: boolean): void {
    if (ended) return
    muted = value
    if (value) {
      pendingAudio.length = 0
      startMuteTimer()
    } else {
      stopMuteTimer()
    }
  }

  /** Applies a voice/speed change to the live call without dropping it. */
  function applyVoice(voice: string, speed: number): void {
    if (ended || socket === null || socket.readyState !== WebSocket.OPEN) return
    const id = voice.trim()
    if (id.length === 0) return
    try {
      const frame: ClientMessage = {
        type: "reset",
        config: {
          agent,
          project: "main",
          input_format: INPUT_FORMAT,
          output_format: OUTPUT_FORMAT,
          tools: tools.map(toWireTool),
          ...(systemPrompt ? { system_prompt: systemPrompt } : {}),
          voice_id: id,
          audio_speed: Math.min(1.5, Math.max(0.5, speed)),
        },
      }
      socket.send(JSON.stringify(frame))
    } catch {
      // A closed socket drops the change; the next call picks it up.
    }
  }

  function end(): void {
    if (ended) return
    ended = true
    ready = false
    flushUser()
    pendingAudio.length = 0
    interruptedTools.clear()
    clearConnectTimer()
    clearEndTimer()
    stopMuteTimer()
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    setPhase("ending")
    setActivity("quiet")

    const target = socket
    socket = null
    if (target === null) {
      setPhase("idle")
      return
    }
    try {
      if (target.readyState === WebSocket.OPEN) {
        target.close(1000, "client ended")
      } else if (target.readyState === WebSocket.CONNECTING) {
        target.close()
      }
    } catch {
      // Already closed.
    }
    setPhase("idle")
  }

  setPhase("connecting")
  if (resumeConversationId && resumeConversationId.trim()) {
    conversationId = resumeConversationId.trim()
    connect(true)
  } else {
    connect(false)
  }

  if (signal !== undefined) {
    if (signal.aborted) {
      end()
    } else {
      signal.addEventListener("abort", end, { once: true })
    }
  }

  return { sendAudio, say, mute, applyVoice, note, conversationId: () => conversationId, end }
}
