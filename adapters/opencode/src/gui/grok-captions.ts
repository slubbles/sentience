/**
 * Phonic Voice — Grok only. Keeps the reply's words in step with its sound.
 *
 * xAI streams a reply's transcript (and its audio) faster than real time, so the
 * captions ran far ahead of what the caller was hearing. This models the
 * player's timeline from the chunks it is handed and reveals the assistant's
 * words in proportion to the audio actually played.
 *
 * It also meters audio into the player: the shared player (audio.ts, not ours
 * to change) drops its whole queue when it gets more than 4 s ahead, so chunks
 * beyond ~2.5 s of queued speech wait here and go out as playback catches up.
 *
 * Pure (clock and timers injected) so it can be tested in Node. Nothing here is
 * used by the Phonic or Gemini paths.
 */
import type { Transcript } from "../voice/protocol"

/** 24 kHz mono PCM16: 48 bytes per millisecond. */
const BYTES_PER_MS = 48
/** The player's start lead for the gemini/grok profile (audio.ts GEMINI_PLAYER_LEAD). */
export const PLAYER_LEAD_MS = 150
/** Queued speech allowed in the player before chunks wait here (its own limit is 4 s). */
export const MAX_AHEAD_MS = 2_500
export const TICK_MS = 80

export interface PacerDeps {
  now(): number
  /** Hands audio to the real player. */
  play(base64: string): void
  /** Shows a caption (the store's applyTranscript). */
  show(transcript: Transcript): void
  setInterval(fn: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
}

export interface CaptionPacer {
  audio(base64: string): void
  transcript(transcript: Transcript): void
  /** Barge-in or a cut reply: drop waiting audio, settle the line. */
  flush(): void
  tick(): void
  stop(): void
  /** Milliseconds of audio waiting here, for tests and logs. */
  waitingMs(): number
}

export function chunkMs(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0
  const bytes = Math.max(0, Math.floor((base64.length * 3) / 4) - padding)
  return bytes / BYTES_PER_MS
}

export function createCaptionPacer(deps: PacerDeps): CaptionPacer {
  /** End of the audio already handed to the player, on deps.now()'s clock. */
  let playEnd = 0
  const waiting: string[] = []
  let waitingTotal = 0
  // The reply being captioned.
  let text = ""
  let final = false
  let startAt = 0
  let receivedMs = 0
  let shown = 0
  let timer: unknown = undefined

  function ensureTimer(): void {
    if (timer === undefined) timer = deps.setInterval(tick, TICK_MS)
  }

  function hand(base64: string, ms: number): void {
    const now = deps.now()
    const start = Math.max(now + PLAYER_LEAD_MS, playEnd)
    if (startAt === 0) startAt = start
    playEnd = start + ms
    deps.play(base64)
  }

  function feed(): void {
    while (waiting.length > 0) {
      const now = deps.now()
      if (playEnd - now > MAX_AHEAD_MS) return
      const next = waiting.shift() as string
      const ms = chunkMs(next)
      waitingTotal -= ms
      hand(next, ms)
    }
  }

  function settle(): void {
    if (text) deps.show({ role: "assistant", text, final: true })
    text = ""
    final = false
    startAt = 0
    receivedMs = 0
    shown = 0
  }

  function reveal(): void {
    if (!text) return
    if (receivedMs === 0) {
      // No sound for this reply (yet): a finished reply with no audio shows at once.
      if (final) settle()
      return
    }
    const now = deps.now()
    const played = Math.min(receivedMs, Math.max(0, now - startAt))
    if (final && waiting.length === 0 && played >= receivedMs) {
      settle()
      return
    }
    let count = Math.floor((text.length * played) / receivedMs)
    if (count < text.length) {
      const space = text.lastIndexOf(" ", count)
      count = space > 0 ? space : 0
    }
    if (count > shown) {
      shown = count
      deps.show({ role: "assistant", text: text.slice(0, count), final: false })
    }
  }

  function tick(): void {
    feed()
    reveal()
    if (!text && waiting.length === 0 && timer !== undefined) {
      deps.clearInterval(timer)
      timer = undefined
    }
  }

  return {
    audio(base64: string) {
      const ms = chunkMs(base64)
      if (ms <= 0) return
      receivedMs += ms
      if (waiting.length > 0 || playEnd - deps.now() > MAX_AHEAD_MS) {
        waiting.push(base64)
        waitingTotal += ms
      } else {
        hand(base64, ms)
      }
      ensureTimer()
    },
    transcript(transcript: Transcript) {
      if (transcript.role !== "assistant") {
        deps.show(transcript)
        return
      }
      // A new reply's words while the last one is still settling: finish the old line first.
      if (final && !transcript.final && transcript.text && !transcript.text.startsWith(text.slice(0, 12))) settle()
      text = transcript.text
      final = transcript.final
      if (!text && final) {
        settle()
        return
      }
      ensureTimer()
      reveal()
    },
    flush() {
      waiting.length = 0
      waitingTotal = 0
      playEnd = 0
      settle()
    },
    tick,
    stop() {
      if (timer !== undefined) deps.clearInterval(timer)
      timer = undefined
      waiting.length = 0
      waitingTotal = 0
      playEnd = 0
      settle()
    },
    waitingMs: () => Math.max(0, waitingTotal),
  }
}
