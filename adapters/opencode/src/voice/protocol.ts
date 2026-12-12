/**
 * Wire and UI contract for Phonic's speech-to-speech WebSocket.
 *
 * Phonic accepts PCM16 mono at 8/16/24/44.1 kHz. We use 16 kHz as a good
 * balance of speech quality, bandwidth, and browser resampling cost.
 */

export const SAMPLE_RATE: 16000 | 24000 = 16000

export const FRAME_MS = 20

/** Phonic rejects any single audio_chunk longer than 40 ms. */
export const MAX_CHUNK_MS = 40

/** Bytes in one mic frame (mono, little-endian Int16). */
export const FRAME_BYTES = (SAMPLE_RATE * FRAME_MS * 2) / 1000

/** Largest payload Phonic accepts in one audio_chunk, in bytes. */
export const MAX_CHUNK_BYTES = (SAMPLE_RATE * MAX_CHUNK_MS * 2) / 1000

export const PHONIC_WS_URL = "wss://api.phonic.ai/v1/sts/ws"

export type AudioFormat = "pcm_8000" | "pcm_16000" | "pcm_24000" | "pcm_44100"

export const INPUT_FORMAT: AudioFormat = "pcm_16000"
export const OUTPUT_FORMAT: AudioFormat = "pcm_16000"

/** Phonic's `say` message rejects text longer than this. */
export const SAY_MAX_CHARS = 1000

/** Phonic's own limits for `tool_call_output_timeout_ms`. */
export const MIN_TOOL_TIMEOUT_MS = 1_000
export const MAX_TOOL_TIMEOUT_MS = 180_000
export const DEFAULT_TOOL_TIMEOUT_MS = 130_000

export type CallPhase =
  | "idle"
  | "connecting"
  | "live"
  | "reconnecting"
  | "ending"
  | "failed"

export type CallActivity = "quiet" | "user" | "thinking" | "speaking"

export type Transcript = {
  role: "user" | "assistant"
  text: string
  final: boolean
  /** Replace this speaker's newest line instead of adding one. */
  replace?: boolean
}

export type ToolCall = {
  id: string
  name: string
  parameters: Record<string, unknown>
}

export type CallFailure = {
  kind: string
  message: string
}

export type PhonicEvent =
  | { type: "phase"; phase: CallPhase }
  | { type: "activity"; activity: CallActivity }
  | { type: "transcript"; transcript: Transcript }
  | { type: "tool"; call: ToolCall }
  | { type: "failure"; failure: CallFailure }
  /**
   * Token counts the server reported. Gemini sends these with each turn; the
   * numbers are cumulative for the session, not per message.
   */
  | {
      type: "usage"
      usage: { audioIn: number; audioOut: number; otherIn: number; otherOut: number }
    }

/** OpenAI function schema, which Phonic uses for inline tool parameters. */
export interface OpenAIFunctionSchema {
  name: string
  description: string
  parameters: Record<string, unknown>
  strict: true
}

export interface OpenAIToolSchema {
  type: "function"
  function: OpenAIFunctionSchema
}

/** Tool authored by the plugin; converted to the wire shape by phonic.ts. */
export interface InlineFunctionTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  /** How long Phonic waits for the client's output. Clamped to 1s..180s. */
  timeoutMs?: number
  /** Force the assistant to speak before the call. Default false. */
  speechBefore?: boolean
}

/**
 * Already-built Phonic inline WebSocket tool. Passed through unchanged, so an
 * integrator can use any Phonic tool option without this module knowing it.
 */
export interface InlineWebSocketTool {
  type: "custom_websocket"
  tool_schema: OpenAIToolSchema
  execution_mode?: "sync" | "async"
  tool_call_output_timeout_ms?: number
  require_speech_before_tool_call?: boolean
  wait_for_speech_before_tool_call?: boolean
  forbid_speech_after_tool_call?: boolean
  forbid_tool_call_after_speech?: boolean
  allow_tool_chaining?: boolean
  wait_for_response?: boolean
  uninterruptible?: boolean
  can_run_during_user_speech?: boolean
}

export type InlineTool = InlineFunctionTool | InlineWebSocketTool
