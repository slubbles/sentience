/**
 * Phonic Voice — Gemini-only tuning, kept pure so it can be tested in Node.
 *
 * Nothing here is used by the Phonic engine path. `state.ts` calls these only
 * when the call runs on Gemini, or for the Gemini-to-Phonic fallback.
 */

/** Spoken when a fresh Gemini call goes live: the same words Phonic's agent uses. */
export const GEMINI_GREETING = "Voice connected. What are we working on?"

/**
 * Extra rules appended to the system prompt on Gemini only. They come from how
 * the developer actually works on voice (long monologues, orchestration calls,
 * "keep it short", Taglish) and from where Gemini differs from Phonic.
 */
/** The pre-r3 Gemini rules, kept for reference and rollback (not used by a call). */
export const GEMINI_PERSONA_LEGACY = [
  "Rules for this engine:",
  "- Keep each reply to one to three short spoken sentences. The developer has asked you to keep it short; give more only when he asks.",
  "- Before calling any tool, say a two-to-four word filler such as \"Checking now.\" or \"One sec.\", then call it, so he never sits in silence.",
  "- Never say what a file, command, session or screen shows until that tool's result is back. If it is not back yet, say you are still waiting.",
  "- He speaks English, Tagalog, or Taglish mixed within one sentence. Understand all of it, and always reply in English unless he asks for Tagalog.",
  "- He thinks out loud: long turns with \"um\", \"uh\" and pauses. Let him finish, do not jump in on a short pause, and do not repeat his words back to him.",
  "- A message that starts with [App narration] comes from the app, not from him. Say its quoted line exactly as written and nothing else.",
  "- When a background job's result arrives, tell him what it found in one sentence, then stop.",
].join("\n")

/**
 * The Gemini rules, ported from the Grok r3 persona (plain/short/direct, no
 * filler before a tool, honest about what it can see, always report results,
 * the 31-tool capability map), with Gemini's own narration and result
 * messages. `pushToTalk` swaps the "let him finish" rule for "each turn is
 * complete", because on push-to-talk he has already finished.
 */
export function geminiPersona(options: { pushToTalk?: boolean } = {}): string {
  return [
    "Rules for this engine:",
    "- You are on a voice call with the developer: natural, direct, a little warm, never stiff.",
    "- Talk plain, simple, short and direct, as much as possible. One to three short spoken sentences. Everyday words, no jargon, no file paths, no code, no lists read aloud. Go technical only when he asks for the technical detail directly, and drop back to plain words after.",
    "- When you need a tool, call it straight away and say nothing before it: no filler, no \"let me check\", no \"one moment\". Speak after the result is back, and then say what it showed in one or two short sentences.",
    "- Background work (ask_opencode, spawn_task): say a two-to-three word acknowledgement such as \"On it.\", start it, and keep talking with him normally. When a result comes back, tell him straight away in plain words, without being asked. Never say you will report back and then stay quiet; if something is still running, say so.",
    "- Never say what a file, command, session, screen or video shows until that tool's result is back. If it is not back yet, say you are still waiting.",
    "- Be honest about what you can perceive. You cannot watch a video. The look tool takes one screenshot, or samples a few still frames of a video, and you get a description of that. So say \"I looked at a screenshot\" or \"I checked a few frames from it\", never \"I'm watching\". When screen sharing is on you get a still picture about once a second at most, not live video. For a video's sound, use hear.",
    "- If he asks whether you can watch a video or see his screen, say in a few words what you can do (a screenshot or a few frames) and call look right away. Do not promise to look later.",
    "- Do not promise to do something later. Do it now with a tool, start it in the background, or say plainly that you cannot.",
    "- He speaks English, Tagalog, or Taglish mixed within one sentence. Understand all of it, and reply in English unless he asks for Tagalog.",
    options.pushToTalk
      ? "- He uses push-to-talk: each turn you hear is complete. Answer it; do not wait for more, and do not repeat his words back to him."
      : "- He thinks out loud: long turns with \"um\", \"uh\" and pauses. Let him finish, do not jump in on a short pause, and do not repeat his words back to him.",
    "- Notes about earlier calls in these instructions are background. Do not bring them up on your own; the app already greets him with where you left off.",
    "- A message that starts with [App narration] comes from the app, not from him. Say its quoted line exactly as written and nothing else.",
    "- A message that starts with [App result] is a background result the app is handing you, not him speaking. Tell him what it found in one or two plain sentences, then stop.",
    "- A message that starts with [App note] is context from the app. Do not answer it.",
    "",
    "What you can do (pick the lightest tool that answers):",
    "- The project: read_file, list_files and run_command (quick commands only) answer most questions yourself; peek shows the branch and what changed. ask_opencode hands real coding work or deep questions to the coding session (background). spawn_task starts a separate background job when he wants several things at once.",
    "- Memory: recall_calls searches what was said on earlier calls (use it when he says \"where we left off\" or asks about a past call); remember, forget and recall_memory keep lasting facts and preferences. list_sessions, read_session and use_session reach his other coding sessions.",
    "- Eyes and ears: look takes a screenshot of his screen (or a window), or samples frames of a video or an image file, and describes it. hear checks a video's or audio file's sound and can transcribe the voiceover.",
    "- Hands, only when he asks you to do something on his screen: list_windows, focus_window, read_window, press_control, set_field, click, hold, scroll, type_text, press_key, dictate. Look or read the window first so you act on what is really there; say what you did in a few words.",
    "- The web: web_lookup searches, web_open reads a page, browse_task does a task in his browser.",
    "- end_the_call when he says goodbye; stay_silent when nothing needs saying.",
  ].join("\n")
}

/** The always-listening (hands-free) Gemini rules. */
export const GEMINI_PERSONA = geminiPersona()

/** Gemini idle hang-up on push-to-talk, like Grok: the next press redials and resumes. */
export const GEMINI_IDLE_HANGUP_MS = 3 * 60_000

/**
 * Idle hang-up for a Gemini push-to-talk call, from the saved `geminiIdleMinutes`
 * (Settings > Gemini > "Hang up when idle"): 0 = never, 0.5 to 30 minutes,
 * anything else or unset = 3 minutes. Same range as Grok's grokIdleMinutes.
 */
export function geminiIdleHangupMs(settings: unknown): number {
  const value = (settings as { geminiIdleMinutes?: unknown } | undefined)?.geminiIdleMinutes
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return GEMINI_IDLE_HANGUP_MS
  return Math.round(Math.min(30, value) * 60_000)
}

/**
 * Gemini push-to-talk. The default, like Grok: only "patient" or "snappy"
 * (hands-free, Gemini's own turn detection) switch it off.
 */
export function geminiPushToTalk(turnTaking: string | undefined): boolean {
  return turnTaking !== "patient" && turnTaking !== "snappy"
}

/** Storage seen through a Gemini key prefix, so Gemini leftovers never land in a Grok call's carry. */
export function geminiCarryStorage<T extends { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void }>(
  storage: T | undefined,
): T | undefined {
  if (!storage) return undefined
  const map = (key: string) => key.replace("phonic-voice:grok-carry:", "phonic-voice:gemini-carry:")
  return {
    getItem: (key: string) => storage.getItem(map(key)),
    setItem: (key: string, value: string) => storage.setItem(map(key), value),
    removeItem: (key: string) => storage.removeItem(map(key)),
  } as T
}

export interface RecapTurn {
  role: "user" | "assistant"
  text: string
}

const RECAP_MAX_CHARS = 3_000
const RECAP_TURNS = 20
const RECAP_TURN_CHARS = 300
const RECAP_STATE_CHARS = 1_200

/**
 * What a rejoined Gemini session is handed so it carries on instead of starting
 * over: open jobs, the head of the standing call-state file, and the newest
 * turns. Capped at 3,000 characters; the oldest turns are dropped first.
 */
export function geminiRecap(input: {
  turns: RecapTurn[]
  stateFile?: string
  jobs?: string[]
  askRunning?: boolean
}): string {
  const head: string[] = []
  const jobs = (input.jobs ?? []).map((job) => job.trim()).filter(Boolean)
  if (jobs.length > 0) head.push(`Background jobs still running: ${jobs.slice(0, 6).join("; ")}.`)
  if (input.askRunning) head.push("A question to the coding session is still running; its answer will arrive on its own.")
  const state = (input.stateFile ?? "").trim()
  if (state) head.push(`Standing call state (start of the file):\n${state.slice(0, RECAP_STATE_CHARS)}`)
  const lines = input.turns
    .filter((turn) => turn.text.trim().length > 0)
    .slice(-RECAP_TURNS)
    .map((turn) => `${turn.role === "user" ? "Developer" : "You"}: ${turn.text.trim().slice(0, RECAP_TURN_CHARS)}`)
  const prefix = head.join("\n\n")
  let budget = RECAP_MAX_CHARS - prefix.length - (prefix ? 2 : 0)
  const kept: string[] = []
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cost = lines[i].length + 1
    if (cost > budget) break
    budget -= cost
    kept.unshift(lines[i])
  }
  const body = kept.join("\n")
  return [prefix, body].filter(Boolean).join("\n\n").slice(0, RECAP_MAX_CHARS)
}

/** Does the caller's unfinished sentence end on a filler, meaning more is coming? */
export function endsWithFiller(text: string): boolean {
  return /\b(um+|uh+|erm+|hmm+|like|and|so|but|or|kasi|tapos|yung|ano|parang|eh)[\s,.…-]*$/i.test(text.trim())
}

/**
 * How many 250 ms ticks of quiet the local end-of-turn backstop waits for.
 * Snappy keeps the original 1 s; patient waits 1.5 s; a trailing filler adds 1 s.
 */
export function backstopTicks(turnTaking: string | undefined, filler: boolean): number {
  const base = turnTaking === "snappy" ? 4 : 6
  return filler ? base + 4 : base
}

/**
 * Local barge-in: the caller talking over a reply for about 160 ms (eight 20 ms
 * frames) clearly above the room's noise floor.
 *
 * Echo guards: the level must also beat the speaker output by a margin
 * (`echoRatio` times the loudest playback level of the last ~500 ms, so a
 * momentary zero reading cannot switch the guard off), and the first 300 ms of
 * a reply are ignored while the echo canceller settles. It fires at most once
 * per reply: the latch is tied to the engine's reply id and resets only when
 * a new reply starts, never on a quiet frame.
 */
export function createBargeIn(frames = 8, minLevel = 0.05, echoRatio = 0.6, warmupFrames = 15, echoWindow = 25) {
  let run = 0
  let playFrames = 0
  let latchedReply: number | undefined
  let currentReply: number | undefined
  const recentPlayback: number[] = []
  return {
    update(level: number, floor: number, playing: boolean, playbackLevel = 0, replyId = 0): boolean {
      recentPlayback.push(Number.isFinite(playbackLevel) ? playbackLevel : 0)
      if (recentPlayback.length > echoWindow) recentPlayback.shift()
      if (replyId !== currentReply) {
        currentReply = replyId
        playFrames = 0
        run = 0
      }
      if (!playing) {
        run = 0
        return false
      }
      playFrames += 1
      if (latchedReply === replyId || playFrames <= warmupFrames) {
        run = 0
        return false
      }
      const echo = Math.max(0, ...recentPlayback) * echoRatio
      const threshold = Math.max(minLevel, floor * 4, echo)
      if (level > threshold) {
        run += 1
        if (run >= frames) {
          latchedReply = replyId
          run = 0
          return true
        }
        return false
      }
      run = 0
      return false
    },
    reset(): void {
      run = 0
      playFrames = 0
      latchedReply = undefined
      currentReply = undefined
      recentPlayback.length = 0
    },
  }
}

/** Failure kinds a second Gemini attempt cannot fix (bad key, permission, quota, bad setup). */
export function isTerminalGeminiFailure(kind: string): boolean {
  return kind === "gemini_auth" || kind === "gemini_quota" || kind === "gemini_close"
}

export type GeminiFailurePlan = "phonic" | "retry-gemini" | "end"

/**
 * What a failed Gemini call does next. Phonic only when the fallback is on,
 * a Phonic key is KNOWN to be saved (an unknown key counts as absent) and
 * Phonic is not known to be out of credit; otherwise
 * one more Gemini attempt (unless the failure is one a retry cannot fix);
 * otherwise the call ends with a clear message.
 */
export function geminiFailurePlan(input: {
  kind: string
  fallbackOn: boolean
  alreadyOnFallback: boolean
  retriedGemini: boolean
  phonicKey: boolean | undefined
  outOfCreditSince: number | undefined
}): GeminiFailurePlan {
  const fallbackUsable =
    input.fallbackOn && !input.alreadyOnFallback && input.phonicKey === true && input.outOfCreditSince === undefined
  if (fallbackUsable) return "phonic"
  if (!input.retriedGemini && !isTerminalGeminiFailure(input.kind)) return "retry-gemini"
  return "end"
}

export const FALLBACK_NO_KEY_MESSAGE =
  "Gemini dropped and there is no Phonic key saved, so there is no Phonic fallback."

/**
 * Did a call that started on Phonic fail for lack of credit? A real 4013 close
 * reaches the window as "The voice connection closed (4013).", which the
 * credit/payment/balance/billing/402/4013 check matches. "The voice connection
 * was rejected by Phonic." is the empty-reason text for other codes (4100-4108,
 * 4300-4323) and is not a credit failure. phonic.ts stays byte-identical.
 */
export function isPhonicCreditFailure(kind: string, message: string, startedOnPhonic: boolean): boolean {
  return startedOnPhonic && isCreditFailure(`${kind} ${message}`)
}

/** A Phonic failure that means "no credit" (Phonic closes 4013 with no other detail). */
export function isCreditFailure(text: string): boolean {
  return /credit|payment|balance|billing|\b402\b|\(4013\)|\b4013\b/i.test(text)
}

const CREDIT_KEY = "phonic-voice:phonic-out-of-credit-at"
/** A credit failure older than this is assumed fixed, so the fallback tries again. */
export const CREDIT_MEMORY_MS = 12 * 60 * 60_000

type KeyStore = Pick<Storage, "getItem" | "setItem" | "removeItem">

function store(given?: KeyStore): KeyStore | undefined {
  if (given) return given
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage
  } catch {
    return undefined
  }
}

export function markPhonicOutOfCredit(now = Date.now(), given?: KeyStore): void {
  try {
    store(given)?.setItem(CREDIT_KEY, String(now))
  } catch {
    // A full or missing store only costs one wasted fallback attempt.
  }
}

export function clearPhonicOutOfCredit(given?: KeyStore): void {
  try {
    store(given)?.removeItem(CREDIT_KEY)
  } catch {
    // Nothing to clear.
  }
}

/** When Phonic was last seen out of credit, if that was recent enough to trust. */
export function phonicOutOfCreditSince(now = Date.now(), given?: KeyStore): number | undefined {
  try {
    const raw = Number(store(given)?.getItem(CREDIT_KEY) ?? "")
    if (!Number.isFinite(raw) || raw <= 0) return undefined
    return now - raw < CREDIT_MEMORY_MS ? raw : undefined
  } catch {
    return undefined
  }
}

function clock(at: number): string {
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
}

export function fallbackSkippedMessage(reason: string, since: number): string {
  return `Gemini stopped (${reason.trim() || "unknown reason"}). I did not switch to Phonic because Phonic was out of credit at ${clock(since)}. Add Phonic credit or turn off the fallback, then start a new call.`
}

export const FALLBACK_NO_CREDIT_MESSAGE =
  "Gemini dropped, and the Phonic backup is out of credit too. Start a new call to retry Gemini, or add Phonic credit."

/** Failure wording for Gemini calls; the Phonic wording stays as it was. */
export function describeGeminiFailure(kind: string, message: string): string {
  const text = `${kind} ${message}`.toLowerCase()
  if (/microphone|mic_|getusermedia|notallowed|permission denied|denied/.test(text) && !/gemini|google/.test(text)) {
    return "Microphone access is blocked. Allow the microphone for OpenCode in your system settings, then try again."
  }
  if (/\b(gemini|google)\b/i.test(message)) return message.trim()
  if (/quota|exhausted|rate|429/.test(text)) {
    return "Gemini's quota for this Google key is used up. Wait a minute, or switch to a paid key."
  }
  if (/token|auth|401|403|api key|forbidden/.test(text)) {
    return "The server could not get a Gemini session token. Check the Google API key, then try again."
  }
  if (/connection|socket|network|disconnect|reconnect|closed|lost/.test(text)) {
    return "The connection to Gemini was lost. Check your network, then try again."
  }
  return message.trim() || "The Gemini call stopped. Try again."
}
