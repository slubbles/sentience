import { createMemo, createSignal } from "solid-js"
import { createStore } from "solid-js/store"
import type { OpenCodeClient } from "@opencode/client"
import { Phonic, type VoiceSettings } from "../rpc"
import type { CallActivity, CallPhase, ToolCall, Transcript } from "../voice/protocol"
import type { CallHandle, StartCallOptions } from "../voice/phonic"
import type { Microphone, Player } from "../voice/audio"
import { getInputDeviceId, journalTextNewest, latestCall, loadCalls, saveCallCached, type JournalTool, type JournalTurn } from "./journal"
import { carryoverPrompt, recallLines, slugOf } from "./carryover"
import { actionKey, isRepeatedFailure, type LastAction } from "./repeat"
import {
  factsFor,
  forgetFacts,
  loadMemory,
  memoryPrompt,
  memoryTexts,
  mergeMemory,
  recentWorkPrompt,
  rememberFact,
  scopeOf,
} from "./memory"
import { getSession, listSessions, readSessionTurns, resolveSession } from "./sessions"
import {
  FALLBACK_NO_CREDIT_MESSAGE,
  FALLBACK_NO_KEY_MESSAGE,
  geminiFailurePlan,
  geminiCarryStorage,
  geminiIdleHangupMs,
  geminiPersona,
  geminiPushToTalk,
  backstopTicks,
  clearPhonicOutOfCredit,
  createBargeIn,
  describeGeminiFailure,
  endsWithFiller,
  fallbackSkippedMessage,
  geminiRecap,
  isCreditFailure,
  isPhonicCreditFailure,
  markPhonicOutOfCredit,
  phonicOutOfCreditSince,
} from "./gemini-tuning"
import { GROK_COST_PER_MINUTE, GROK_PERSONA, grokEndSummary, grokGreeting } from "./grok-tuning"
import { createCaptionPacer, type CaptionPacer } from "./grok-captions"
import { addToCarry, jobFinishedLine, loadCarry, saveCarry, type CarriedJob } from "./grok-carry"
import { PHONIC_OUT_OF_CREDIT_MESSAGE, PHONIC_PERSONA, isPhonicOutOfCredit, phonicCarryStorage, phonicGreetingOption, phonicJobLine, spaceSentences } from "./phonic-tuning"
import type { SentienceBridge } from "../voice/sentience"
import type { SentienceRpc } from "../voice/sentience-client"

/**
 * What a minute of a call costs, in US dollars. Phonic bills a flat rate;
 * Gemini bills audio in and out separately, and a normal call is roughly one
 * minute of microphone plus half a minute of speech back.
 */
export const PHONIC_COST_PER_MINUTE = 0.07
export const GEMINI_COST_PER_MINUTE = 0.012

/** The rate for whichever engine the call is running on. */
export function costPerMinute(engine: string | undefined): number {
  if (engine === "grok") return GROK_COST_PER_MINUTE
  return engine === "gemini" ? GEMINI_COST_PER_MINUTE : PHONIC_COST_PER_MINUTE
}

/**
 * The Sentience memory bridge, opened once per window. The core runs on the
 * plugin server (it needs Node); the window only holds an RPC client, so the
 * GUI bundle stays free of Node modules. Never allowed to break a call: any
 * failure leaves the Gemini engine with no bridge, which is exactly how it
 * ran before.
 */
let sentienceBridgePromise: Promise<SentienceBridge> | undefined
async function loadSentienceBridge(rpc: SentienceRpc): Promise<SentienceBridge | undefined> {
  try {
    sentienceBridgePromise ??= (async () => {
      const { createSentienceClient } = await import("../voice/sentience-client")
      return createSentienceClient(rpc)
    })()
    const bridge = await sentienceBridgePromise
    if (!bridge.enabled) sentienceBridgePromise = undefined
    return bridge.enabled ? bridge : undefined
  } catch {
    sentienceBridgePromise = undefined
    return undefined
  }
}

/**
 * The Downloads folder where call-state files live. The server honours
 * PHONIC_DOWNLOADS for the same folder; the window only puts the path into a
 * work order, so it resolves it from the environment when the window has one
 * and otherwise leaves the usual per-user folder for the session to resolve.
 */
function downloadsDir(): string {
  const env = typeof process === "undefined" ? undefined : process.env
  const configured = env?.PHONIC_DOWNLOADS?.trim()
  if (configured) return configured
  const home = env?.USERPROFILE?.trim() || env?.HOME?.trim()
  return home ? `${home}\\Downloads` : "%USERPROFILE%\\Downloads"
}

/**
 * What Gemini charges per token, in dollars. Audio is priced far above text and
 * images, and each direction is priced apart, so a per-minute guess drifts as
 * soon as a call is mostly listening or mostly talking.
 */
const GEMINI_RATE = {
  audioIn: 3 / 1_000_000,
  audioOut: 12 / 1_000_000,
  // gemini-4-live text and image rates (thinking is billed as output text).
  otherIn: 0.75 / 1_000_000,
  otherOut: 4.5 / 1_000_000,
}

/** Dollars for one token report from the server. */
export function usageDollars(usage: {
  audioIn: number
  audioOut: number
  otherIn: number
  otherOut: number
}): number {
  return (
    usage.audioIn * GEMINI_RATE.audioIn +
    usage.audioOut * GEMINI_RATE.audioOut +
    usage.otherIn * GEMINI_RATE.otherIn +
    usage.otherOut * GEMINI_RATE.otherOut
  )
}

export type CaptionLine = {
  role: "user" | "assistant"
  text: string
  final: boolean
}

export type VoiceFailure = {
  kind: string
  message: string
}

export interface VoiceStore {
  phase(): CallPhase
  activity(): CallActivity
  captions(): readonly CaptionLine[]
  muted(): boolean
  elapsed(): number
  cost(): number
  failure(): VoiceFailure | undefined
  settings(): VoiceSettings | undefined
  micLevel(): number
  outputLevel(): number
  sessionID(): string | undefined
  /** A call is starting, live, reconnecting or ending. */
  active(): boolean
  /** Audio is flowing now. */
  live(): boolean
  /** Frames are being sent to the model right now. */
  sharingScreen(): boolean
  /** The engine of the current or last call. */
  engine(): "phonic" | "gemini" | "grok"
  /** The live call is Grok with push-to-talk on. */
  pushToTalk(): boolean
  /** Grok: the socket is hung up after idle; pressing to talk redials it. */
  idleParked(): boolean
  /** Grok: audio seconds of this call so far (xAI's own report, else a local estimate). */
  billedSeconds(): number | undefined
  /** True when billedSeconds() is the local estimate, not xAI's figure. */
  billedEstimated(): boolean
  /** Push-to-talk is held right now. */
  talking(): boolean
  pttPress(): void
  pttRelease(): void
  start(sessionID?: string): Promise<void>
  /** Ends the call. `why` lands in the renderer log, so an ending is never a mystery. */
  stop(why?: string): void
  toggleMute(): void
  mute(next: boolean): void
  send(text: string): void
  applyVoice(voice: string, speed: number): void
  applyDevice(deviceId: string): void
  retry(): Promise<void>
  loadSettings(): Promise<VoiceSettings>
  saveSettings(next: VoiceSettings): Promise<void>
  dispose(): void
}

export interface VoiceDeps {
  /** Read the client at call time: it changes when the server restarts. */
  client(): OpenCodeClient
  /** The routed session, read when the user starts a call. */
  sessionID(): string | undefined
}

/**
 * The window calls the server part through its Rpc token. Methods with an empty
 * input schema still take `{}`, as the RPC client requires one argument.
 */

interface VoiceData {
  phase: CallPhase
  activity: CallActivity
  captions: CaptionLine[]
  muted: boolean
  elapsed: number
  failure: VoiceFailure | undefined
  settings: VoiceSettings | undefined
  micLevel: number
  outputLevel: number
}

export function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`
}

/**
 * Builds the call prompt: the base rules, the attached session, how the last
 * call ended, the standing state file, recent history and saved facts.
 */
function callPrompt(
  base: string,
  title: string,
  directory: string,
  sessionID: string,
  stateFile?: string,
): string {
  const lines = [base]
  const label = title || "Untitled session"
  const where = directory ? ` in the folder "${directory}"` : ""
  lines.push(
    `This call is attached to the session "${label}"${where}. Call list_sessions to see the developer's other sessions, read_session to catch up on one, and use_session to switch to it.`,
  )
  // The actual conversation beats any summary: this is the newest call's tail.
  const carry = carryoverPrompt(loadCalls(), {
    sessionID,
    sessionDir: directory,
    sessionTitle: title,
  })
  if (carry) lines.push(carry)
  if (stateFile && stateFile.trim()) {
    lines.push(
      [
        "The standing project state file says:",
        stateFile.trim().slice(0, 4_000),
        "Treat it as background, not as something to read aloud. It is already here, so do not run a command to read it.",
      ].join("\n"),
    )
  }
  const history = recentWorkPrompt(loadCalls(), sessionID, 3, directory)
  if (history) lines.push(history)
  const facts = memoryPrompt(undefined, scopeOf(directory))
  if (facts) lines.push(facts)
  return lines.join("\n\n")
}

export function createVoiceStore(deps: VoiceDeps): VoiceStore {
  const [state, setState] = createStore<VoiceData>({
    phase: "idle",
    activity: "quiet",
    captions: [],
    muted: false,
    elapsed: 0,
    failure: undefined,
    settings: undefined,
    micLevel: 0,
    outputLevel: 0,
  })

  /** Dollars from the server's own token counts; zero until it reports any. */
  const [measuredCost, setMeasuredCost] = createSignal(0)

  /** Declared before cost(): a memo runs once at creation. Grok: the socket is hung up after idle; the next press redials. */
  const [idleParkedSignal, setIdleParked] = createSignal(false)
  /** Grok: what this call has cost so far, from xAI's own report or a local estimate. */
  const [grokUsageSignal, setGrokUsage] = createSignal<{ seconds: number; source: "xai" | "estimate"; usd: number } | undefined>(undefined)
  const [engineSignal, setEngineSignal] = createSignal<"phonic" | "gemini" | "grok">("phonic")

  const cost = createMemo(() => {
    const grokUsage = grokUsageSignal()
    if (grokUsage && engineSignal() === "grok") return grokUsage.usd
    const measured = measuredCost()
    if (measured > 0) return measured
    return (state.elapsed / 60) * costPerMinute(state.settings?.engine)
  })

  // A reload during a call leaves the saved draft behind; show it until a new call starts.
  const restored = latestCall()
  if (restored && Date.now() - (restored.endedAt ?? restored.startedAt) < 15 * 60_000) {
    setState(
      "captions",
      restored.turns.map((turn) => ({ role: turn.role, text: turn.text, final: true })),
    )
  }

  // Mirror the newest calls up on load, so the main session can read past
  // calls — including ones saved before mirroring existed.
  try {
    const text = journalTextNewest(10)
    if (text.length > 0) void deps.client().rpc(Phonic).saveJournal({ text }).catch(() => undefined)
  } catch {
    // A stuck mirror must not stop the window.
  }

  let starting = false
  let startedAt = 0
  let timer: ReturnType<typeof setInterval> | undefined
  let activeSession: string | undefined
  let call: CallHandle | undefined
  let microphone: Microphone | undefined
  let player: Player | undefined
  let abort: AbortController | undefined
  let settingsTask: Promise<VoiceSettings> | undefined
  let journalSession: string | undefined
  let journalStartedAt = 0
  let journalTurns: JournalTurn[] = []
  let journalTools: JournalTool[] = []
  /** When the state file was last handed to the session, and how many turns it saw. */
  let lastStateOrderAt = 0
  let stateOrderTurns = 0
  /** The next soft checkpoint, in seconds into the call. */
  let nextCheckpointAt = 600
  let watcher: AbortController | undefined
  let lastNewsAt = 0
  /** Phonic only: finished-job lines waiting for a quiet moment (never dropped). */
  const phonicNews: string[] = []
  /** Phonic only: the last moment the call was not quiet (a news line waits 1.5 s of quiet). */
  let phonicBusyAt = 0
  let askStartedAt = 0
  let lastProgressAt = 0
  let progressStage = 0
  let lastActivityLabel = ""
  let lastCommand = ""
  let inputRate = 16_000
  /** The folder the active session runs in; empty until the call starts. */
  let sessionDir = ""
  let sessionTitle = ""
  let lastGapLog = 0
  let lastLateLog = 0
  /** Whether the caller has already been warned that the call is nearly up. */
  let capWarned = false
  /** Ticks of microphone silence, and whether the caller has spoken since the last turn end. */
  let quietTicks = 0
  let spokeSinceTurnEnd = false
  /** Background level the mic settles to, so steady noise cannot hold the Gemini turn open. */
  let quietFloor = 0.01
  /** Ticks of a silent microphone, and whether the caller has been warned. */
  let silentTicks = 0
  let silentWarned = false
  /** The developer's own last words, so dictation does not paraphrase them. */
  let lastUserSaid = ""
  /** The line before that, for "put that in the box" pointing at what came before. */
  let previousUserSaid = ""
  /** Set when a Gemini call is continuing on Phonic, so the caller is told. */
  let switchedToPhonic = false
  /** Which engine the Phonic fallback came from; it only changes the words spoken. */
  let fallbackFrom: "gemini" | "grok" = "gemini"
  /** Gemini only: this call already made its one extra Gemini attempt. */
  let geminiRetried = false
  /** Gemini only: whether a Phonic key is saved (checked at call start; undefined = unknown). */
  let geminiPhonicKey: boolean | undefined
  /** Gemini only: the key check in flight, so a failure can wait for it (at most 2 s). */
  let geminiKeyCheck: Promise<void> | undefined
  /** Gemini only: a failure is waiting for the key check (at most 2 s) to pick a plan. */
  let geminiFailureHeld: import("../voice/protocol").PhonicEvent | undefined
  /** The engine this call is actually running on. */
  let engineUsed: "phonic" | "gemini" | "grok" = "phonic"
  /** Grok push-to-talk: whether the live call uses it, and whether it is held now. */
  const [pushToTalk, setPushToTalk] = createSignal(false)
  const [talking, setTalking] = createSignal(false)
  /** Forces the next start onto a given engine, used by the fallback. */
  let forceEngine: "phonic" | "gemini" | undefined
  /** Gemini only: the caller's unfinished words, so the turn backstop can spot a trailing "um". */
  let geminiUserPartial = ""
  /** Gemini only: local barge-in detector (the engine drops the interrupted reply). */
  const geminiBargeIn = createBargeIn()
  /** When audio last actually reached the player, and when words last arrived. */
  let lastAudioAt = 0
  let lastQuietLog = 0
  /**
   * Microphone frames wait here and leave at a steady 20 ms beat. The worklet
   * produces them on time, but a stalled main thread delivers a clump late, and
   * a hole followed by a burst is harder to transcribe than a smooth stream.
   */
  const micQueue: string[] = []
  let micTimer: ReturnType<typeof setInterval> | undefined
  let micFramesSent = 0

  function startMicPacer() {
    if (micTimer !== undefined) return
    micTimer = setInterval(() => {
      if (micQueue.length === 0) return
      // If the queue has run long, catch up rather than falling behind: send
      // everything, so latency cannot grow without bound.
      const burst = micQueue.length > 12 ? micQueue.length : 1
      for (let i = 0; i < burst && micQueue.length > 0; i += 1) {
        const frame = micQueue.shift()
        if (frame !== undefined) {
          call?.sendAudio(frame)
          micFramesSent += 1
        }
      }
    }, 20)
  }

  function stopMicPacer() {
    if (micTimer !== undefined) {
      clearInterval(micTimer)
      micTimer = undefined
    }
    micQueue.length = 0
  }

  /** Hands a captured frame to the pacer instead of the socket directly. */
  function queueMicFrame(frame: string) {
    if (state.muted) return
    // Gemini push-to-talk sends each frame as it is captured. The 20 ms pacer
    // can tick slower than the mic (Windows timers), and a backlog there would
    // hold held and tail audio back past activityEnd, clipping the last word.
    if (engineUsed === "gemini" && pushToTalk() && call) {
      while (micQueue.length > 0) {
        const queued = micQueue.shift()
        if (queued !== undefined) {
          call.sendAudio(queued)
          micFramesSent += 1
        }
      }
      call.sendAudio(frame)
      micFramesSent += 1
      return
    }
    if (micQueue.length >= 150) micQueue.shift()
    micQueue.push(frame)
    startMicPacer()
    // Gemini only: cut the reply the moment the caller talks over it, instead of
    // waiting for the server's "interrupted" or a late transcript.
    // Not on Gemini push-to-talk: there a press is the barge-in.
    if (engineUsed === "gemini" && !pushToTalk() && call && player) {
      const output = player.level()
      const playing = state.activity === "speaking" || output > 0.01
      const engine = call as unknown as { bargeIn?: () => boolean; replyId?: () => number }
      if (geminiBargeIn.update(microphone?.level() ?? 0, quietFloor, playing, output, engine.replyId?.() ?? 0)) {
        // The engine interrupts the reply on Gemini's side and throws away the
        // rest of it; only then is the local audio cut.
        if (engine.bargeIn?.() === true) {
          player.flush()
          grokPacer?.flush()
          try {
            console.log("[phonic-voice] gemini local barge-in: reply cut")
          } catch {
            // Logging must never break a call.
          }
        }
      }
    }
  }

  /** Reports a playback gap at most once a second, so the log stays readable. */
  function noteGap(lateMs: number) {
    const now = Date.now()
    if (now - lastGapLog < 1_000) return
    lastGapLog = now
    try {
      // The window's visibility tells the next call whether Chromium was
      // throttling a background window or the audio really stalled in front.
      const hidden = typeof document === "undefined" ? "?" : document.visibilityState
      console.log("[phonic-voice] playback gap ms:", lateMs, "window:", hidden)
    } catch {
      // Logging must never break a call.
    }
  }

  /** Reports a late microphone frame at most once a second. */
  function noteLate(ageMs: number) {
    const now = Date.now()
    if (now - lastLateLog < 1_000) return
    lastLateLog = now
    try {
      console.log("[phonic-voice] mic frame late ms:", ageMs)
    } catch {
      // Logging must never break a call.
    }
  }

  /** Reports a change in the output device's state, which can be silent. */
  function noteAudioState(state: string, pausedMs: number) {
    try {
      console.log("[phonic-voice] output state:", state, "paused ms:", pausedMs)
    } catch {
      // Logging must never break a call.
    }
  }

  /**
   * The failure the caller described as "I see the text streaming but I don't
   * hear the voice": words arrive, the player gets nothing. Say so in the log
   * and try to bring the output back, rather than waiting for it to recover on
   * its own.
   */
  function checkQuiet() {
    if (lastAudioAt === 0) return
    const now = Date.now()
    const quiet = now - lastAudioAt
    if (quiet < 3_000) return
    if (now - lastQuietLog < 5_000) return
    lastQuietLog = now
    const before = player?.state() ?? "none"
    const acted = player?.recover() ?? false
    try {
      console.log(
        "[phonic-voice] text without audio ms:",
        quiet,
        "output state:",
        before,
        acted ? "(resuming)" : "",
      )
    } catch {
      // Logging must never break a call.
    }
  }

  /**
   * Leaves a note about the call so the next one starts with it. Written on
   * hang-up and again two minutes before the cap, because a call that ends at
   * the limit used to leave nothing behind at all.
   */
  function saveMemorySummary() {
    if (journalTurns.length < 2) return
    // Every engine (Phonic too, since Dec 10): remember where the call stopped, not its opening line.
    const when = new Date(journalStartedAt || Date.now())
    const day = `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, "0")}-${String(when.getDate()).padStart(2, "0")}`
    const fact = grokEndSummary(journalTurns, day, sessionTitle)
    if (fact) {
      rememberFact(fact, scopeOf(sessionDir))
      syncMemory()
    }
  }

  /**
   * Asks the attached session to update the project's call-state file in
   * Downloads. Fire-and-forget: the call is over (or still live at a
   * checkpoint), so nothing may wait for it and nothing is spoken back.
   */
  function saveCallStateWorkOrder(reason: "ended" | "checkpoint") {
    if (state.settings?.autoSaveCallState === false) return
    const sessionID = journalSession
    if (!sessionID) return
    if (journalTurns.length < 4) return
    const elapsed = journalStartedAt > 0 ? Date.now() - journalStartedAt : 0
    // A two-minute call is a check-in, not a work session.
    if (elapsed < 120_000) return
    const now = Date.now()
    // Checkpoints are deduped; the final order at hang-up always goes out, even
    // if a checkpoint fired moments earlier.
    if (reason === "checkpoint" && now - lastStateOrderAt < 60_000) return
    if (reason === "checkpoint" && journalTurns.length <= stateOrderTurns) return
    lastStateOrderAt = now
    stateOrderTurns = journalTurns.length

    const target = `${downloadsDir()}\\${slugOf(sessionDir)}-call-state.md`
    const recent = journalTurns
      .slice(-20)
      .map((turn) => `${turn.role === "user" ? "Developer" : "Voice"}: ${turn.text.replace(/\s+/g, " ").slice(0, 400)}`)
      .join("\n")
    const intro =
      reason === "ended"
        ? "Voice call just ended."
        : "Voice call checkpoint (the call is still running)."
    const text = [
      `${intro} Update the call-state file ${target}.`,
      "Replace only the status and open-items sections with what changed in this call. Keep the existing header and structure; if the file does not exist, create it with a short header. Do not ask a question back — just write it.",
      "What was said, newest last:",
      recent,
    ].join("\n")

    void import("../voice/bridge")
      .then((bridge) =>
        bridge.askSession({
          client: deps.client().session,
          sessionID,
          text,
          timeoutMs: 120_000,
        }),
      )
      .catch(() => undefined)
  }

  /** Pushes the local facts to the server, so clearing the window cannot lose them. */
  function syncMemory() {
    try {
      void deps
        .client()
        .rpc(Phonic)
        .saveMemory({ facts: memoryTexts() })
        .catch(() => undefined)
    } catch {
      // The local copy still works.
    }
  }

  /** Pulls facts the server kept from an earlier window, once per session. */
  let memoryPulled = false
  async function pullMemory() {
    if (memoryPulled) return
    memoryPulled = true
    try {
      const stored = await deps.client().rpc(Phonic).memory({})
      if (Array.isArray(stored.facts) && stored.facts.length > 0) mergeMemory(stored.facts)
    } catch {
      // Nothing stored, or the server is unreachable.
    }
  }

  /**
   * Background jobs started with spawn_task. Each runs in its own child session,
   * so several can work at once instead of queueing into one.
   */
  const children = new Map<string, { title: string; startedAt: number }>()
  /** Grok only: children entries that are the main coding session (an ask that outlasted its wait). */
  const grokMainJobs = new Set<string>()

  /**
   * Grok only: ask_opencode that outlasts its 170 s wait keeps being watched, and its
   * result is told to the caller when it lands (Phonic and Gemini keep handleTool's line).
   */
  async function grokTool(tool: ToolCall): Promise<unknown> {
    const output = await handleTool(tool)
    const result = output as { stillRunning?: boolean } | undefined
    if (tool.name !== "ask_opencode" || !result || result.stillRunning !== true) return output
    const sessionID = activeSession ?? deps.sessionID()
    if (!sessionID) return output
    children.set(sessionID, { title: "your earlier request", startedAt: Date.now() })
    grokMainJobs.add(sessionID)
    startChildWatch()
    return {
      text: "The coding session is still working on it. It keeps going, and you will be told the result as soon as it finishes. Tell the user that in one short sentence.",
      stillRunning: true,
    }
  }
  /** Grok only: keeps the reply's captions in step with its audio (and meters audio into the player). */
  let grokPacer: CaptionPacer | undefined

  /** Grok and Gemini: a finished job or answer is told to the caller, never throttled or dropped. */
  function deliverGrokResult(line: string) {
    const grok = call as unknown as { report?: (text: string) => void } | undefined
    if (grok && typeof grok.report === "function") {
      grok.report(line)
      return
    }
    const session = journalSession || activeSession || deps.sessionID()
    if (session) addToCarry(carryStorage(), session, { results: [{ text: line, at: Date.now() }], jobs: [] })
  }

  /** Where leftovers are kept: Gemini keeps its own, so a Grok call never sees them (and back). */
  function carryStorage() {
    return engineUsed === "gemini" ? geminiCarryStorage(storageOrUndefined()) : storageOrUndefined()
  }

  function storageOrUndefined() {
    try {
      return typeof localStorage === "undefined" ? undefined : localStorage
    } catch {
      return undefined
    }
  }
  let childTimer: ReturnType<typeof setInterval> | undefined

  function startChildWatch() {
    if (childTimer !== undefined) return
    childTimer = setInterval(() => {
      if (children.size === 0) {
        if (childTimer !== undefined) {
          clearInterval(childTimer)
          childTimer = undefined
        }
        return
      }
      void checkChildren()
    }, 5_000)
  }

  async function checkChildren() {
    for (const [id, info] of [...children]) {
      try {
        const client = deps.client() as unknown as {
          session: { context(input: { sessionID: string }): Promise<readonly unknown[]> }
        }
        const messages = await client.session.context({ sessionID: id })
        const list = messages as Array<{
          type?: string
          time?: { completed?: number }
          content?: Array<{ type?: string; text?: string }>
        }>
        const last = list[list.length - 1]
        const done =
          last?.type === "idle" ||
          (last?.type === "assistant" && typeof last.time?.completed === "number")
        if (!done) continue

        let said = ""
        for (let i = list.length - 1; i >= 0 && said.length === 0; i -= 1) {
          const message = list[i]
          if (message.type !== "assistant") continue
          said = (message.content ?? [])
            .filter((part) => part.type === "text" && typeof part.text === "string")
            .map((part) => part.text?.trim() ?? "")
            .filter(Boolean)
            .join(" ")
        }
        if (engineUsed === "grok" || engineUsed === "gemini") {
          // Grok and Gemini: told in plain words as soon as the caller and the model are idle; never rate-limited away.
          deliverGrokResult(jobFinishedLine({ ...info, main: grokMainJobs.has(id) }, said))
          children.delete(id)
          grokMainJobs.delete(id)
          continue
        }
        // Phonic: the model knows at once; the spoken line waits for a quiet moment instead of being dropped.
        const line = phonicJobLine(info.title, said)
        call?.note(line)
        queuePhonicNews(line)
        children.delete(id)
      } catch {
        // Keep it in the list; a transient read failure is not a failure.
        if (Date.now() - info.startedAt > 30 * 60_000) children.delete(id)
      }
    }
  }

  /** Whether this call is sending screen frames. Reset when the call ends. */
  let sharing = false
  /** Sizes of the last frame, and of the real screen, so clicks can be scaled. */
  let frameWidth = 0
  let frameHeight = 0
  let screenWidth = 0
  let screenHeight = 0
  /** Where the real screen starts; negative when a monitor sits to the left. */
  let screenLeft = 0
  let screenTop = 0
  /** The last frame sent, so an unchanged screen is not billed twice. */
  let lastFrameJpeg = ""
  let lastFrameAt = 0
  /** How long a still screen may go unresent before one is sent anyway. */
  const FRAME_HEARTBEAT_MS = 10_000

  /** Frames are being sent to the model right now. */
  function sharingScreen(): boolean {
    return sharing && state.phase === "live"
  }

  function stopTimer() {
    if (timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
  }

  /** Newest line for each side, for the card on top of other apps. */
  function newestCaption(role: "user" | "assistant"): string {
    const lines = state.captions
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (lines[i].role === role) return lines[i].text
    }
    return ""
  }

  /**
   * How the call that is ending should be remembered when it was not the caller
   * hanging up. Set just before `release(true)` on the failure paths; without it
   * every dropped call was saved (and recapped to the next call) as "you hung up
   * normally".
   */
  let endingAs: "failed" | "disconnected" | undefined

  /** Marks the ending call as dropped (it had started) or failed (it never did). */
  function markDropped() {
    endingAs = journalTurns.length > 0 || (startedAt > 0 && Date.now() - startedAt > 15_000) ? "disconnected" : "failed"
  }

  function release(end: boolean, why?: string) {
    if (call || journalStartedAt > 0) {
      const live = startedAt > 0 ? Math.round((Date.now() - startedAt) / 1000) : 0
      try {
        console.log(
          "[phonic-voice] call ended:",
          why ?? (end ? "ended by the app" : "the engine closed the call"),
          "engine:",
          engineUsed,
          "after s:",
          live,
          "saved as:",
          endingAs ?? (end ? "hung-up" : "disconnected"),
        )
      } catch {
        // Logging must never break a call.
      }
    }
    stopTimer()
    stopMicPacer()
    setTalking(false)
    sharing = false
    lastFrameJpeg = ""
    lastFrameAt = 0
    if (childTimer !== undefined) {
      clearInterval(childTimer)
      childTimer = undefined
    }
    if (engineUsed === "grok" || engineUsed === "gemini") {
      // Grok and Gemini: settle the caption that was pacing, then keep unspoken results and unfinished jobs for the next call.
      grokPacer?.stop()
      grokPacer = undefined
      const grok = call as unknown as { pendingReports?: () => string[] } | undefined
      const pending = typeof grok?.pendingReports === "function" ? grok.pendingReports() : []
      const session = journalSession || activeSession
      if (session && (pending.length > 0 || children.size > 0)) {
        const now = Date.now()
        addToCarry(carryStorage(), session, {
          results: pending.map((text) => ({ text, at: now })),
          jobs: [...children].map(([id, info]): CarriedJob => ({ id, title: info.title, startedAt: info.startedAt, ...(grokMainJobs.has(id) ? { main: true } : {}) })),
        })
      }
    }
    if (engineUsed === "phonic") {
      // Phonic: unspoken job results and unfinished jobs go to the next Phonic call (its own slot).
      const session = journalSession || activeSession
      if (session && (phonicNews.length > 0 || children.size > 0)) {
        const now = Date.now()
        addToCarry(phonicCarryStorage(storageOrUndefined()), session, {
          results: phonicNews.map((text) => ({ text, at: now })),
          jobs: [...children].map(([id, info]): CarriedJob => ({ id, title: info.title, startedAt: info.startedAt })),
        })
      }
    }
    phonicNews.length = 0
    phonicBusyAt = 0
    children.clear()
    grokMainJobs.clear()
    watcher?.abort()
    watcher = undefined
    if (journalStartedAt > 0 && journalSession) {
      flushDraft()
      saveMemorySummary()
      saveCallStateWorkOrder("ended")
      const conversationId = call?.conversationId() ?? undefined
      const gemini = call as unknown as { resumeHandle?: () => string | null } | undefined
      const resumeHandle = typeof gemini?.resumeHandle === "function" ? (gemini.resumeHandle() ?? undefined) : undefined
      saveCallCached({
        id: `${journalSession}-${journalStartedAt}`,
        sessionID: journalSession,
        ...(sessionDir ? { sessionDir } : {}),
        startedAt: journalStartedAt,
        endedAt: Date.now(),
        ...(conversationId ? { conversationId } : {}),
        ...(resumeHandle ? { resumeHandle } : {}),
        engine: engineUsed,
        ending: endingAs ?? (end ? "hung-up" : "disconnected"),
        turns: journalTurns.slice(),
        tools: journalTools.slice(),
      })
      // Mirror once more so the Downloads roll records how the call ended, not
      // just the last draft before hang-up.
      void deps
        .client()
        .rpc(Phonic)
        .saveJournal({ text: journalTextNewest(10), ...(sessionDir ? { project: slugOf(sessionDir) } : {}) })
        .catch(() => undefined)
    }
    if (worstPersistMs > 50) {
      try {
        console.log("[phonic-voice] journal write worst ms:", worstPersistMs)
      } catch {
        // Logging must never break a call.
      }
    }
    worstPersistMs = 0
    journalStartedAt = 0
    journalTurns = []
    journalTools = []
    if (microphone) {
      const lost = microphone.dropped()
      const worst = microphone.lag()
      if (lost > 0 || worst > 0) {
        try {
          console.log("[phonic-voice] mic frames dropped:", lost, "worst lag ms:", worst)
        } catch {
          // Logging must never break a call.
        }
      }
    }
    if (player) {
      const cuts = player.skips()
      const gaps = player.underruns()
      if (cuts > 0 || gaps > 0) {
        try {
          console.log("[phonic-voice] playback cuts:", cuts, "gaps:", gaps)
        } catch {
          // Logging must never break a call.
        }
      }
      // The silence nobody hears: the output device not running while audio
      // kept arriving. This is what "I see the text but hear nothing" looks like.
      const paused = player.pausedMs()
      if (paused > 500) {
        try {
          console.log("[phonic-voice] output paused ms:", paused)
        } catch {
          // Logging must never break a call.
        }
      }
    }
    microphone?.stop()
    microphone = undefined
    player?.stop()
    player = undefined
    const handle = call
    call = undefined
    if (end && handle) {
      try {
        handle.end()
      } catch {
        // The socket is already gone; nothing to close.
      }
    }
    const controller = abort
    abort = undefined
    controller?.abort()
    endingAs = undefined
    setState({ micLevel: 0, outputLevel: 0 })
  }

  /**
   * Saves the call as it goes, so a reload can show it. Writes are coalesced:
   * this used to re-serialize the whole journal on every transcript line and
   * every tool call, on the same thread that feeds the microphone.
   */
  let persistTimer: ReturnType<typeof setTimeout> | undefined
  let lastPersistMs = 0
  let worstPersistMs = 0

  function persistNow() {
    if (!journalSession || journalStartedAt === 0) return
    const started = Date.now()
    const conversationId = call?.conversationId() ?? undefined
    saveCallCached({
      id: `${journalSession}-${journalStartedAt}`,
      sessionID: journalSession,
      ...(sessionDir ? { sessionDir } : {}),
      startedAt: journalStartedAt,
      endedAt: Date.now(),
      ...(conversationId ? { conversationId } : {}),
      engine: engineUsed,
      ending: "disconnected",
      turns: journalTurns.slice(),
      tools: journalTools.slice(),
    })
    lastPersistMs = Date.now() - started
    if (lastPersistMs > worstPersistMs) worstPersistMs = lastPersistMs
    // Mirror to the server too, so the main session can read what was said and
    // the server can keep a readable roll in Downloads current.
    void deps
      .client()
      .rpc(Phonic)
      .saveJournal({ text: journalTextNewest(10), ...(sessionDir ? { project: slugOf(sessionDir) } : {}) })
      .catch(() => undefined)
  }

  function persistDraft() {
    if (!journalSession || journalStartedAt === 0) return
    if (persistTimer !== undefined) return
    persistTimer = setTimeout(() => {
      persistTimer = undefined
      persistNow()
    }, 2_000)
  }

  function flushDraft() {
    if (persistTimer !== undefined) {
      clearTimeout(persistTimer)
      persistTimer = undefined
    }
    persistNow()
  }

  /** Moves the call onto another session: file tools, peek and delegation follow it. */
  async function switchSession(nextID: string) {
    const info = await getSession(deps.client(), nextID)
    activeSession = nextID
    sessionDir = info?.directory ?? ""
    sessionTitle = info?.title ?? ""
    watcher?.abort()
    watcher = new AbortController()
    void watchSession(nextID, watcher.signal)
    return info
  }

  /**
   * Reads a session far enough back to be useful, including whatever the
   * compaction summary preserved, so a long project is not reduced to its last
   * few turns.
   */
  async function sessionDigest(sessionID: string, turns: number): Promise<string> {
    const info = await getSession(deps.client(), sessionID)
    const history = await readSessionTurns(deps.client(), sessionID, turns)
    const lines: string[] = []
    lines.push(
      `This call now works in the session "${info?.title || "Untitled session"}" in the folder "${info?.directory || sessionDir}".`,
    )
    if (history.length > 0) {
      lines.push("The most recent turns of that session were:")
      for (const turn of history) {
        lines.push(`${turn.who === "user" ? "Developer" : "Assistant"}: ${turn.text}`)
      }
    }
    lines.push(
      "Treat that as your own working context. When you are unsure what the project really is, look at the files or ask the coding session rather than guessing.",
    )
    return lines.join("\n\n")
  }

  /** Phonic only: keeps a finished-job line until the call is quiet (at most 10 waiting). */
  function queuePhonicNews(line: string) {
    phonicNews.push(line)
    if (phonicNews.length > 10) phonicNews.shift()
  }

  /**
   * Phonic only, on the call timer: speaks the oldest waiting line once nobody
   * has been talking (or waiting on a tool) for 1.5 s. Phonic says it word for word.
   */
  function drainPhonicNews() {
    if (engineUsed !== "phonic" || !call || state.phase !== "live") return
    const now = Date.now()
    if (state.activity !== "quiet") {
      phonicBusyAt = now
      return
    }
    if (phonicNews.length === 0 || now - phonicBusyAt < 1_500 || now - lastNewsAt < 1_500) return
    const line = phonicNews.shift()
    if (!line) return
    lastNewsAt = now
    phonicBusyAt = now
    call.say(line)
  }

  /** Speaks one short line, at most every 8 seconds, never over the assistant. */
  function sayNews(text: string): boolean {
    const now = Date.now()
    if (now - lastNewsAt < 8_000) return false
    // Gemini only: Phonic's say is spoken word for word, but Gemini's say is the
    // developer's own typed words. Narration goes through announce instead,
    // which holds the line until the caller and the model have finished.
    if ((engineUsed === "gemini" || engineUsed === "grok") && call && "announce" in call) {
      const spoken = (call as unknown as { announce(line: string): boolean }).announce(text)
      if (spoken) lastNewsAt = now
      return spoken
    }
    // Never talk over the assistant or the caller; the news can wait.
    if (state.activity === "speaking" || state.activity === "user") return false
    lastNewsAt = now
    call?.say(text)
    return true
  }

  /** Turns a tool's input into one plain line about what the session is doing. */
  function describeActivity(input: Record<string, unknown>): string {
    const command = typeof input.command === "string" ? input.command.trim().toLowerCase() : ""
    if (command) {
      if (/\b(test|vitest|jest|pytest|playwright|cypress|spec)\b/.test(command)) return "Running the tests."
      if (/\b(build|compile|tsc|webpack|rollup|next build)\b/.test(command)) return "Building the project."
      if (/\b(npm|pnpm|yarn|bun)\s+(i|install|add|ci)\b/.test(command)) return "Installing packages."
      if (/\bgit\b/.test(command)) return "Checking the repository."
      if (/\b(curl|wget|https?)\b/.test(command)) return "Fetching something from the web."
      return "Running a command."
    }
    if (
      typeof input.oldString === "string" ||
      typeof input.newString === "string" ||
      typeof input.content === "string"
    ) {
      return "Editing a file."
    }
    if (typeof input.filePath === "string" || typeof input.path === "string") return "Reading a file."
    if (typeof input.pattern === "string" || typeof input.query === "string") return "Searching the code."
    return ""
  }

  async function watchSession(sessionID: string, signal: AbortSignal) {
    const client = deps.client() as unknown as {
      event: {
        subscribe(options?: {
          types?: string[]
          signal?: AbortSignal
        }): AsyncIterable<{
          type: string
          data?: { sessionID?: string; input?: Record<string, unknown> }
        }>
      }
    }
    try {
      for await (const event of client.event.subscribe({
        types: ["permission.asked", "session.tool.failed", "session.tool.called"],
        signal,
      })) {
        if (signal.aborted) return
        if (event.data?.sessionID !== sessionID) continue

        if (event.type === "permission.asked") {
          sayNews("I need your approval in the app before I can go on.")
          continue
        }
        if (event.type === "session.tool.failed") {
          sayNews("A step failed. I am working around it.")
          continue
        }

        const input = event.data?.input
        if (!input) continue
        const command = typeof input.command === "string" ? input.command : ""
        if (command) lastCommand = command.slice(0, 200)
        const label = describeActivity(input)
        if (label && label !== lastActivityLabel && sayNews(label)) {
          lastActivityLabel = label
        }
      }
    } catch {
      // The stream ends with the call.
    }
  }

  /**
   * Grok only: xAI can send several cumulative final transcripts for one spoken
   * turn ("I want you to study", "I want you to study everything first", ...).
   * A later one rewrites the caller's latest line (caption and saved journal)
   * instead of adding the sentence again. Returns true when it rewrote a line.
   */
  function grokRewritesUserLine(transcript: Transcript): boolean {
    const text = transcript.text.trim()
    if (!text) return false
    // A turn released since the last line is a new turn, unless the engine says it is a rewrite.
    if (!transcript.replace && grokTurnSlot) return false
    const norm = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
    const next = norm(text)
    const grows = (previous: string) => {
      const before = norm(previous)
      return before.length > 0 && (next === before || next.startsWith(before) || (transcript.replace === true && before.startsWith(next)))
    }
    const lines = state.captions
    let index = -1
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 4); i -= 1) {
      if (lines[i].role === "user") {
        index = i
        break
      }
    }
    if (index < 0 || !lines[index].final) return false
    if (!transcript.replace && !grows(lines[index].text)) return false
    // Keep the longer wording when a late, shorter copy arrives.
    const keep = norm(lines[index].text).length > next.length && grows(lines[index].text) ? lines[index].text : text
    setState("captions", index, { role: "user", text: keep, final: true })
    for (let i = journalTurns.length - 1; i >= Math.max(0, journalTurns.length - 4); i -= 1) {
      if (journalTurns[i].role === "user") {
        journalTurns[i] = { ...journalTurns[i], text: keep }
        persistDraft()
        break
      }
    }
    lastUserSaid = keep
    return true
  }

  /**
   * Grok only: xAI's transcript of a push-to-talk turn often lands after the reply
   * has started, which put the caller's words under the answer (one turn off). The
   * line goes back where the turn was released, before the reply, in the captions
   * and in the saved journal.
   */
  function grokPlaceUserLine(transcript: Transcript): boolean {
    const slot = grokTurnSlot
    grokTurnSlot = undefined
    const text = transcript.text.trim()
    if (!slot || !text) return false
    const lines = state.captions
    if (slot.caption >= lines.length || slot.caption < 0) return false
    const after = lines.slice(slot.caption)
    if (after.length === 0 || after.some((line) => line.role !== "assistant")) return false
    setState("captions", (current) => capped([...current.slice(0, slot.caption), { role: "user", text, final: true }, ...current.slice(slot.caption)]))
    const entry: JournalTurn = { role: "user", text, at: Date.now() }
    const journalAfter = journalTurns.slice(slot.journal)
    if (slot.journal <= journalTurns.length && journalAfter.every((turn) => turn.role === "assistant")) journalTurns.splice(slot.journal, 0, entry)
    else journalTurns.push(entry)
    persistDraft()
    previousUserSaid = lastUserSaid
    lastUserSaid = text
    return true
  }

  /**
   * Phonic only: Phonic grows a settled line when the caller keeps talking within
   * a few seconds (replace: true). When a short assistant line (an app progress
   * line such as "Reading a file.") lands in between, the grown line used to be
   * saved again below it. The earlier line takes the grown text instead, and any
   * later copy of the same turn is dropped, in the captions and the journal.
   */
  function phonicRewritesUserLine(transcript: Transcript): boolean {
    const text = transcript.text.trim()
    if (!text) return false
    const norm = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
    const next = norm(text)
    const grewFrom = (previous: string) => {
      const before = norm(previous)
      return before.length > 0 && (next === before || next.startsWith(before))
    }
    let turn = -1
    for (let i = journalTurns.length - 1; i >= Math.max(0, journalTurns.length - 4); i -= 1) {
      if (journalTurns[i].role === "user") {
        turn = i
        break
      }
    }
    // The newest saved line is already the caller's: the normal path rewrites it.
    if (turn < 0 || turn === journalTurns.length - 1 || !grewFrom(journalTurns[turn].text)) return false
    journalTurns[turn] = { ...journalTurns[turn], text }
    persistDraft()
    lastUserSaid = text
    setState("captions", (current) => {
      const from = Math.max(0, current.length - 6)
      let first = -1
      for (let i = from; i < current.length; i += 1) {
        if (current[i].role === "user" && (grewFrom(current[i].text) || !current[i].final)) {
          first = i
          break
        }
      }
      if (first < 0) return capped([...current, { role: "user", text, final: true }])
      const next = current.slice(0, first + 1)
      next[first] = { role: "user", text, final: true }
      for (let i = first + 1; i < current.length; i += 1) {
        const line = current[i]
        if (line.role === "user" && (!line.final || grewFrom(line.text))) continue
        next.push(line)
      }
      return next
    })
    return true
  }

  /** Keeps the caption list bounded without moving a live partial out of view. */
  function capped(lines: CaptionLine[]): CaptionLine[] {
    return lines.length > 120 ? lines.slice(lines.length - 120) : lines
  }

  /**
   * Captions stream in as a growing partial per speaker, then settle as one
   * final line. Partials are replaced in place wherever that speaker's newest
   * line sits, so a reply that the caller talks over is not left on screen
   * twice, and an empty final clears a partial that was never spoken.
   */
  function applyTranscript(transcript: Transcript) {
    // Grok, and Gemini on push-to-talk: one line per turn, placed before the reply.
    if ((engineUsed === "grok" || (engineUsed === "gemini" && pushToTalk())) && transcript.role === "user" && transcript.final) {
      if (grokRewritesUserLine(transcript)) return
      if (grokPlaceUserLine(transcript)) return
    }
    // Phonic: a continuation that lands after a short assistant line folds back into the line it grew from.
    if (engineUsed === "phonic" && transcript.role === "user" && transcript.final && transcript.replace === true && phonicRewritesUserLine(transcript)) return
    const line: CaptionLine = { role: transcript.role, text: transcript.text, final: transcript.final }
    if (transcript.final && transcript.text.trim()) {
      if (transcript.role === "user") {
        previousUserSaid = lastUserSaid
        lastUserSaid = transcript.text.trim()
      }
      const entry: JournalTurn = { role: transcript.role, text: transcript.text.trim(), at: Date.now() }
      // A continuation rewrites the line it grew out of, so the saved call does
      // not show the same sentence twice.
      const last = journalTurns[journalTurns.length - 1]
      if (transcript.replace && last && last.role === entry.role) journalTurns[journalTurns.length - 1] = entry
      else journalTurns.push(entry)
      persistDraft()
    }
    setState("captions", (current) => {
      let index = -1
      for (let i = current.length - 1; i >= 0; i -= 1) {
        if (current[i].role === line.role) {
          index = i
          break
        }
      }
      // A continuation may only rewrite a settled line; otherwise it is a turn.
      const replaceable =
        transcript.replace && index >= 0 && index === current.length - 1 && current[index].final
      if (replaceable) {
        const next = current.slice()
        next[index] = line
        return next
      }
      const existing = index >= 0 ? current[index] : undefined
      if (existing && !existing.final) {
        // Same words repeated: keep the partial as it is unless this settles it.
        if (!line.final && existing.text === line.text) return current
        if (line.final && line.text.trim().length === 0) {
          const next = current.slice()
          next.splice(index, 1)
          return next
        }
        const next = current.slice()
        next[index] = line
        return next
      }
      if (line.text.trim().length === 0) return current
      // The same settled words only dedupe when nothing was said since; a
      // genuine repeat after another turn is its own line.
      if (existing && existing.text === line.text && index === current.length - 1) return current
      return capped([...current, line])
    })
  }

  function describeFailure(kind: string, message: string): string {
    const text = `${kind} ${message}`.toLowerCase()
    if (/microphone|mic_|getusermedia|notallowed|permission|denied/.test(text)) {
      return "Microphone access is blocked. Allow the microphone for OpenCode in your system settings, then try again."
    }
    // Phonic's out-of-credit close (4013) reaches here as "closed (4013)", which the token check below would misread as 401.
    if (isPhonicOutOfCredit(kind, message)) return PHONIC_OUT_OF_CREDIT_MESSAGE
    if (/credit|payment|balance|quota|402/.test(text)) {
      return "Phonic has no credits left. Add credits to your Phonic account, then try again."
    }
    if (/token|auth|401|403|api key|forbidden/.test(text)) {
      return "The server could not get a Phonic session token. Check that your Phonic API key is set, then try again."
    }
    if (/connection|socket|network|disconnect|reconnect|closed|lost/.test(text)) {
      return "The connection to Phonic was lost. Check your network, then try again."
    }
    return message.trim() || "The voice call stopped. Try again."
  }

  function describeError(error: unknown): VoiceFailure {
    const value = error as { name?: unknown; message?: unknown; data?: { message?: unknown } } | null
    const name = typeof value?.name === "string" ? value.name : ""
    const raw =
      typeof value?.message === "string"
        ? value.message
        : typeof value?.data?.message === "string"
          ? value.data.message
          : typeof error === "string"
            ? error
            : ""
    const text = `${name} ${raw}`.toLowerCase()
    // Grok only: the server's own words name the real problem (no xAI key,
    // a refused token), so they are shown as they are, not as a Phonic error.
    const grokProblem = (error as { grokProblem?: unknown } | null)?.grokProblem
    if (typeof grokProblem === "string") {
      return {
        kind: grokProblem === "no_key" ? "grok_key_missing" : grokProblem === "rejected" ? "grok_auth" : grokProblem === "quota" ? "grok_quota" : "grok_connect",
        message: raw.slice(0, 400),
      }
    }
    if (engineUsed === "grok" && !/xai|grok/.test(text) && !/microphone|getusermedia|notallowed|notfound/.test(text)) {
      return {
        kind: "grok_connect",
        message: "Grok Voice could not start: the voice plugin did not answer. Fully quit and reopen OpenCode, then try again.",
      }
    }
    if (engineUsed === "grok" && /xai|grok/.test(text) && !/microphone|getusermedia/.test(text)) {
      return {
        kind: /no xai (api )?key/.test(text) ? "grok_key_missing" : /refused|rejected|401|403|unauthor/.test(text) ? "grok_auth" : "grok_connect",
        message: raw.slice(0, 300),
      }
    }
    if (name === "NotAllowedError" || name === "NotFoundError" || /microphone|permission|denied|getusermedia/.test(text)) {
      return {
        kind: "microphone",
        message:
          "Microphone access is blocked. Allow the microphone for OpenCode in your system settings, then try again.",
      }
    }
    if (/credit|payment|balance|quota|402|insufficient/.test(text)) {
      return {
        kind: "credits",
        message: "Phonic has no credits left. Add credits to your Phonic account, then try again.",
      }
    }
    if (/token|401|403|unauthor|forbidden|api key/.test(text)) {
      return {
        kind: "token",
        message: "The server could not get a Phonic session token. Check that your Phonic API key is set, then try again.",
      }
    }
    if (/fetch|network|socket|econn|timeout|timed out|unreachable|refused/.test(text)) {
      return {
        kind: "connection",
        message: "Cannot reach the OpenCode server. Wait a moment, then try again.",
      }
    }
    return { kind: "call", message: "The voice call could not start. Try again." }
  }

  function failFromError(error: unknown) {
    const failure = describeError(error)
    markDropped()
    release(true, `could not start: ${failure.kind}`)
    startedAt = 0
    setState({ phase: "failed", activity: "quiet", failure })
    maybeFallbackFromGrok(failure)
  }

  /**
   * Grok failed and the developer opted in ("Fall back to Phonic", off by default):
   * continue on Phonic, but only when a Phonic key is KNOWN to exist and Phonic is
   * not known to be out of credit. Gemini is not used as a target: nothing can say
   * whether it has a key. The failure stays on screen unless the switch happens.
   */
  function maybeFallbackFromGrok(failure: VoiceFailure) {
    if (engineUsed !== "grok" || switchedToPhonic || state.settings?.fallbackToPhonic !== true) return
    if (failure.kind === "microphone" || phonicOutOfCreditSince() !== undefined) return
    const session = activeSession
    let ready: Promise<{ phonicKey: boolean }>
    try {
      ready = deps.client().rpc(Phonic).geminiFallbackReady({})
    } catch {
      return
    }
    void Promise.race([ready, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("slow")), 2_000))])
      .then((result) => {
        if (!result.phonicKey || state.phase !== "failed" || engineUsed !== "grok" || switchedToPhonic) return
        switchedToPhonic = true
        fallbackFrom = "grok"
        forceEngine = "phonic"
        try {
          console.log("[phonic-voice] grok failure:", failure.kind, "-> phonic")
        } catch {
          // Logging must never break a call.
        }
        setState({ phase: "failed", activity: "quiet", failure: undefined })
        void start(session)
      })
      .catch(() => undefined)
  }

  function handleEvent(event: import("../voice/protocol").PhonicEvent) {
    // Ignore anything that arrives after the call was ended or torn down.
    if (!call) return
    switch (event.type) {
      case "activity":
        // Talking over the assistant cuts its audio immediately (barge-in).
        if (event.activity === "user") {
          player?.flush()
          grokPacer?.flush()
        }
        setState("activity", event.activity)
        return
      case "transcript":
        // Words without sound is a fault; check whenever a reply is streaming.
        if (event.transcript.role === "assistant") checkQuiet()
        if (engineUsed === "gemini" && event.transcript.role === "user") {
          geminiUserPartial = event.transcript.final ? "" : event.transcript.text
        }
        // Grok: the reply's words are revealed as its audio plays.
        if ((engineUsed === "grok" || engineUsed === "gemini") && grokPacer && event.transcript.role === "assistant") grokPacer.transcript(event.transcript)
        // Phonic: the pieces of a reply spoken around a tool call get their missing space back.
        else if (engineUsed === "phonic" && event.transcript.role === "assistant" && event.transcript.text) applyTranscript({ ...event.transcript, text: spaceSentences(event.transcript.text) })
        else applyTranscript(event.transcript)
        return
      case "usage": {
        // Cumulative for the session, so the newest report is the truth.
        const dollars = usageDollars(event.usage)
        setMeasuredCost((previous) => (dollars > previous ? dollars : previous))
        return
      }
      case "failure": {
        let failureMessage: string | undefined
        // Optional safety net, off by default. When the developer turns it on, a
        // Gemini call that dies continues on Phonic and says so out loud, rather
        // than stopping dead in the middle of their work.
        if (engineUsed === "gemini" && geminiPhonicKey === undefined && geminiKeyCheck !== undefined) {
          // The key check has not returned: give it up to 2 s, then decide. An
          // unknown key counts as absent, so this ends in a Gemini retry at worst.
          const pending = geminiKeyCheck
          geminiKeyCheck = undefined
          // Held: the engine sends phase "failed" right after the failure, and its
          // handler must not release the call before the plan is chosen.
          geminiFailureHeld = event
          void Promise.race([pending, new Promise<void>((resolve) => setTimeout(resolve, 2_000))]).then(() => {
            geminiFailureHeld = undefined
            if (engineUsed !== "gemini") return
            // The caller hung up meanwhile: the call is gone, nothing to plan.
            if (!call || state.phase === "idle") return
            handleEvent(event)
          })
          return
        }
        if (engineUsed === "gemini") {
          // Gemini fallback health: Phonic only with a KNOWN saved key and no known
          // credit failure; otherwise one more Gemini attempt before giving up.
          const since = phonicOutOfCreditSince()
          const plan = geminiFailurePlan({
            kind: event.failure.kind,
            fallbackOn: state.settings?.fallbackToPhonic === true,
            alreadyOnFallback: switchedToPhonic,
            retriedGemini: geminiRetried,
            phonicKey: geminiPhonicKey,
            outOfCreditSince: since,
          })
          if (plan === "phonic" || plan === "retry-gemini") {
            if (plan === "phonic") switchedToPhonic = true
            else geminiRetried = true
            forceEngine = plan === "phonic" ? "phonic" : "gemini"
            // A held failure left the phase at "connecting" (its phase "failed" was
            // not applied); start() only begins from idle or failed.
            if (state.phase !== "idle" && state.phase !== "failed") setState("phase", "failed")
            try {
              console.log("[phonic-voice] gemini failure:", event.failure.kind, "->", plan)
            } catch {
              // Logging must never break a call.
            }
            release(true, `switching engine after ${event.failure.kind}`)
            startedAt = 0
            setState({ phase: "failed", activity: "quiet", failure: undefined })
            void start(activeSession)
            return
          }
          const reason = describeGeminiFailure(event.failure.kind, event.failure.message)
          if (state.settings?.fallbackToPhonic === true && !switchedToPhonic) {
            if (geminiPhonicKey === false) failureMessage = `${FALLBACK_NO_KEY_MESSAGE} ${reason}`
            else if (since !== undefined) failureMessage = fallbackSkippedMessage(reason, since)
          }
        }
        // A call that started on Phonic and ran out of credit: remember it, so the
        // next Gemini failure retries Gemini instead of falling back into it.
        if (engineUsed === "phonic" && !switchedToPhonic && isPhonicCreditFailure(event.failure.kind, event.failure.message, true)) {
          markPhonicOutOfCredit()
        }
        // The Gemini-to-Phonic fallback call itself failed for lack of credit:
        // remember it, and retry Gemini once before saying exactly that.
        if (switchedToPhonic && engineUsed === "phonic" && isCreditFailure(`${event.failure.kind} ${event.failure.message}`)) {
          markPhonicOutOfCredit()
          if (!geminiRetried) {
            geminiRetried = true
            forceEngine = "gemini"
            release(true, `switching engine after ${event.failure.kind}`)
            startedAt = 0
            setState({ phase: "failed", activity: "quiet", failure: undefined })
            void start(activeSession)
            return
          }
          failureMessage = FALLBACK_NO_CREDIT_MESSAGE
        }
        setState({
          phase: "failed",
          activity: "quiet",
          failure: {
            kind: event.failure.kind,
            message:
              failureMessage ??
              (engineUsed === "grok"
                ? event.failure.message
                : engineUsed === "gemini"
                ? describeGeminiFailure(event.failure.kind, event.failure.message)
                : describeFailure(event.failure.kind, event.failure.message)),
          },
        })
        markDropped()
        release(true, `failure ${event.failure.kind}: ${String(event.failure.message).slice(0, 160)}`)
        startedAt = 0
        if (engineUsed === "grok" && state.failure) maybeFallbackFromGrok(state.failure)
        return
      }
      case "phase": {
        if (event.phase === "failed" && geminiFailureHeld !== undefined) {
          // The Gemini failure is waiting for the key check: keep the call so the
          // plan (fallback, one Gemini retry, or end) can still run.
          return
        }
        if (event.phase === "failed") {
          setState({ phase: "failed", activity: "quiet" })
          if (!state.failure) {
            setState("failure", { kind: "call", message: "The call ended unexpectedly. Try again." })
          }
          markDropped()
          release(true, "the engine reported the call failed")
          startedAt = 0
          return
        }
        if (event.phase === "idle") {
          setState({ phase: "idle", activity: "quiet" })
          release(false, "the engine closed the call (server or assistant ended it)")
          startedAt = 0
          return
        }
        // The Gemini-to-Phonic fallback reached Phonic, so its credit is fine again.
        if (event.phase === "live" && switchedToPhonic && engineUsed === "phonic") clearPhonicOutOfCredit()
        setState("phase", event.phase)
        return
      }
    }
  }

  /**
   * While a call is live, tell the caller when OpenCode needs approval.
   * Read-only listener; it never drives the session.
   */
  function inlineTools(): StartCallOptions["tools"] {
    return [
      {
        type: "custom_websocket",
        execution_mode: "async",
        tool_call_output_timeout_ms: 180000,
        wait_for_response: true,
        allow_tool_chaining: false,
        tool_schema: {
          type: "function",
          function: {
            name: "ask_opencode",
            description:
              "Ask the OpenCode coding session a question. Use it for anything about the user's code, files or this project. This runs in the background, so tell the user you are on it and keep talking; the answer arrives on its own when the work finishes.",
            parameters: {
              type: "object",
              properties: {
                text: {
                  type: "string",
                  description: "The question to ask, in plain language.",
                },
              },
              required: ["text"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 5000,
        tool_schema: {
          type: "function",
          function: {
            name: "stay_silent",
            description: "Do nothing. Use it when the user is not asking about the code.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 5000,
        tool_schema: {
          type: "function",
          function: {
            name: "end_the_call",
            description: "End the voice call when the user says goodbye.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 5000,
        tool_schema: {
          type: "function",
          function: {
            name: "recall_calls",
            description:
              "Search earlier voice calls with this user, newest matches first. Use it when they ask what was said or decided on a previous call, and proactively at the start of a call to catch up if the carry-over block is thin.",
            parameters: {
              type: "object",
              properties: {
                query: { type: "string", description: "Words to look for. Empty returns the most recent lines." },
              },
              required: ["query"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 5000,
        tool_schema: {
          type: "function",
          function: {
            name: "peek",
            description:
              "Read-only look at the working copy. Use it when the user asks what changed or which branch they are on, without starting work.",
            parameters: {
              type: "object",
              properties: {
                what: {
                  type: "string",
                  description: "Either changes (files changed) or branch (current branch name).",
                },
              },
              required: ["what"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 15000,
        tool_schema: {
          type: "function",
          function: {
            name: "web_lookup",
            description:
              "Search the public web. Use it for general facts, current events, docs, errors, or anything outside the user's own project, instead of asking the coding session.",
            parameters: {
              type: "object",
              properties: {
                query: { type: "string", description: "What to search for." },
              },
              required: ["query"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 15000,
        tool_schema: {
          type: "function",
          function: {
            name: "web_open",
            description:
              "Open one web page and read its text. Use it when the user gives a link or a search result needs detail.",
            parameters: {
              type: "object",
              properties: {
                url: { type: "string", description: "The page address." },
              },
              required: ["url"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 5000,
        tool_schema: {
          type: "function",
          function: {
            name: "remember",
            description:
              "Save one short fact or preference so it is known on later calls, such as how the developer likes to work or a decision they made.",
            parameters: {
              type: "object",
              properties: {
                text: { type: "string", description: "One short sentence to remember." },
              },
              required: ["text"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 5000,
        tool_schema: {
          type: "function",
          function: {
            name: "forget",
            description: "Drop saved facts whose text contains the given words.",
            parameters: {
              type: "object",
              properties: {
                text: { type: "string", description: "Words to match against saved facts." },
              },
              required: ["text"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 5000,
        tool_schema: {
          type: "function",
          function: {
            name: "recall_memory",
            description:
              "Read the saved facts again. Use it when asked what you remember, or after saving something this call.",
            parameters: {
              type: "object",
              properties: {},
              required: [],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 8000,
        tool_schema: {
          type: "function",
          function: {
            name: "list_sessions",
            description:
              "List the developer's recent coding sessions across all projects, newest first. Use it when they mention a project or session by name.",
            parameters: {
              type: "object",
              properties: {
                limit: { type: "integer", description: "How many sessions to list, up to 20." },
              },
              required: ["limit"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 8000,
        tool_schema: {
          type: "function",
          function: {
            name: "read_session",
            description:
              "Read the last few turns of another session so you can catch up before talking about it. Does not change anything.",
            parameters: {
              type: "object",
              properties: {
                session: {
                  type: "string",
                  description: "A session id, or words from its title such as a project name.",
                },
                turns: { type: "integer", description: "How many turns to read, up to 20." },
              },
              required: ["session", "turns"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 8000,
        tool_schema: {
          type: "function",
          function: {
            name: "use_session",
            description:
              "Switch this call to another session. After that, the file tools, peek and ask_opencode all work in that session.",
            parameters: {
              type: "object",
              properties: {
                session: {
                  type: "string",
                  description: "A session id, or words from its title such as a project name.",
                },
              },
              required: ["session"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 10000,
        tool_schema: {
          type: "function",
          function: {
            name: "list_files",
            description:
              "List a folder in the user's project. Use it to find files before reading them. Empty path means the project root.",
            parameters: {
              type: "object",
              properties: {
                path: { type: "string", description: "Folder path relative to the project root, or empty for the root." },
              },
              required: ["path"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 10000,
        tool_schema: {
          type: "function",
          function: {
            name: "read_file",
            description:
              "Read part of one file in the user's project so you can answer questions about it without asking the coding session.",
            parameters: {
              type: "object",
              properties: {
                path: { type: "string", description: "File path relative to the project root." },
                from_line: { type: "integer", description: "First line to read, starting at 1." },
                max_lines: { type: "integer", description: "How many lines to read, up to 400." },
              },
              required: ["path", "from_line", "max_lines"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 60000,
        tool_schema: {
          type: "function",
          function: {
            name: "run_command",
            description:
              "Run one quick command in the project folder, such as git status or a single test file. Use ask_opencode for anything slow or multi-step.",
            parameters: {
              type: "object",
              properties: {
                command: { type: "string", description: "The shell command to run." },
                timeout_seconds: { type: "integer", description: "Seconds to wait before giving up, up to 180." },
              },
              required: ["command", "timeout_seconds"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 75000,
        tool_schema: {
          type: "function",
          function: {
            name: "look",
            description:
              "See with your own eyes. Use it to look at the developer's screen, at a rendered video, or at an image file, and then say what is actually there. Prefer this over asking them to describe what they see.",
            parameters: {
              type: "object",
              properties: {
                target: {
                  type: "string",
                  description: "screen for the developer's screen, video for frames of a video file, image for a picture file.",
                },
                path: {
                  type: "string",
                  description: "File path for video or image, relative to the project. Ignored for screen.",
                },
                window: {
                  type: "string",
                  description: "Words from a window title to capture instead of the whole screen. Optional.",
                },
                question: {
                  type: "string",
                  description: "What you want to know about what you see, in one short sentence.",
                },
              },
              required: ["target", "path", "window", "question"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 30000,
        tool_schema: {
          type: "function",
          function: {
            name: "hear",
            description:
              "Check the audio of a video or audio file: how loud it is, its peak, how much is silent, whether it clips, and what the voiceover actually says. Use it when the developer asks how a render sounds or what is said in it.",
            parameters: {
              type: "object",
              properties: {
                path: { type: "string", description: "File path relative to the project root." },
                transcribe: {
                  type: "boolean",
                  description: "Also return the words spoken, transcribed. Slower, so only when asked what it says.",
                },
              },
              required: ["path", "transcribe"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 15000,
        tool_schema: {
          type: "function",
          function: {
            name: "click",
            description:
              "Click one point on the developer's screen. Give the coordinates of the picture you are shown, not of the full screen.",
            parameters: {
              type: "object",
              properties: {
                x: { type: "integer", description: "Pixels across in the picture you are shown." },
                y: { type: "integer", description: "Pixels down in the picture you are shown." },
                count: { type: "integer", description: "1 for a click, 2 to double-click and open something." },
              },
              required: ["x", "y", "count"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 15000,
        tool_schema: {
          type: "function",
          function: {
            name: "hold",
            description:
              "Press and hold a point on the screen, then release. Use it for a long press, a context menu, or dragging something.",
            parameters: {
              type: "object",
              properties: {
                x: { type: "integer", description: "Pixels across in the picture you are shown." },
                y: { type: "integer", description: "Pixels down in the picture you are shown." },
                ms: { type: "integer", description: "How long to hold, in milliseconds, between 100 and 5000." },
              },
              required: ["x", "y", "ms"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 15000,
        tool_schema: {
          type: "function",
          function: {
            name: "scroll",
            description: "Scroll the window in front, up or down.",
            parameters: {
              type: "object",
              properties: {
                amount: { type: "integer", description: "Positive scrolls up, negative scrolls down, 3 is a screenful." },
              },
              required: ["amount"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 15000,
        tool_schema: {
          type: "function",
          function: {
            name: "type_text",
            description: "Type text into whatever is focused on the developer's screen.",
            parameters: {
              type: "object",
              properties: {
                text: { type: "string", description: "The exact text to type." },
              },
              required: ["text"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 15000,
        tool_schema: {
          type: "function",
          function: {
            name: "press_key",
            description: "Press one key or key combination, such as ENTER, TAB or CTRL+S.",
            parameters: {
              type: "object",
              properties: {
                key: { type: "string", description: "The combination, for example CTRL+S or ENTER." },
              },
              required: ["key"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 15000,
        tool_schema: {
          type: "function",
          function: {
            name: "focus_window",
            description: "Bring a window to the front, by words from its title.",
            parameters: {
              type: "object",
              properties: {
                window: { type: "string", description: "Words from the window title, such as Notepad or Chrome." },
              },
              required: ["window"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 120000,
        tool_schema: {
          type: "function",
          function: {
            name: "browse_task",
            description:
              "Do something in a web browser, such as opening a page, clicking a button or filling a form. It uses the developer's real browser when the browse extension is connected, and OpenCode's own browser tab otherwise. It finds elements by name, so it does not miss like a pixel click can.",
            parameters: {
              type: "object",
              properties: {
                task: {
                  type: "string",
                  description: "What to do in the browser, in plain words, one task at a time.",
                },
              },
              required: ["task"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 25000,
        tool_schema: {
          type: "function",
          function: {
            name: "list_windows",
            description: "List the windows that are open, so you know what the developer could be looking at.",
            parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 25000,
        tool_schema: {
          type: "function",
          function: {
            name: "read_window",
            description:
              "Read the controls of the window in front of the developer, by number and name: buttons, fields, tabs. Use it before pressing anything, so you know the real names. When one name appears twice, use its number to say which. Controls marked hidden are inside a closed panel or menu; open the panel first. A busy window is read in pages: if it says there are more, call read_window again with the next offset.",
            parameters: {
              type: "object",
              properties: {
                offset: {
                  type: "number",
                  description: "Where to carry on reading from. Leave out for the first page; use the next offset a result gives you for more.",
                },
              },
              required: [],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 25000,
        tool_schema: {
          type: "function",
          function: {
            name: "press_control",
            description:
              "Press a button, tab or menu item in the window in front, by its name. Read the window first so the name is exact. This works in any normal app, not just browsers.",
            parameters: {
              type: "object",
              properties: {
                name: { type: "string", description: "Words from the control's name, as read_window showed them." },
                index: {
                  type: "number",
                  description: "The number read_window printed for it. Use this when several controls share a name.",
                },
              },
              required: ["name"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 25000,
        tool_schema: {
          type: "function",
          function: {
            name: "dictate",
            description:
              "Type the developer's own last words into a named field, word for word, without changing them. Use it when they say 'type this' or 'put that in the search box'.",
            parameters: {
              type: "object",
              properties: {
                field: { type: "string", description: "Words from the field's name, as read_window showed them." },
                index: {
                  type: "number",
                  description: "The number read_window printed for it, when several fields share a name.",
                },
              },
              required: ["field"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 25000,
        tool_schema: {
          type: "function",
          function: {
            name: "set_field",
            description: "Type into a named text field in the window in front. Read the window first to get the name.",
            parameters: {
              type: "object",
              properties: {
                name: { type: "string", description: "Words from the field's name." },
                text: { type: "string", description: "What to put in it." },
                index: {
                  type: "number",
                  description: "The number read_window printed for it, when several fields share a name.",
                },
              },
              required: ["name", "text"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
      {
        type: "custom_websocket",
        execution_mode: "sync",
        tool_call_output_timeout_ms: 15000,
        tool_schema: {
          type: "function",
          function: {
            name: "spawn_task",
            description:
              "Start a second job in its own background session while this call carries on. Use it when the developer wants several independent jobs at once. Say out loud that it started, and keep talking.",
            parameters: {
              type: "object",
              properties: {
                text: {
                  type: "string",
                  description: "A clear, self-contained instruction for the new session, under 2000 characters.",
                },
              },
              required: ["text"],
              additionalProperties: false,
            },
            strict: true,
          },
        },
      },
    ] as StartCallOptions["tools"]
  }
  /**
   * Refuses to repeat the exact call that just failed. The prompt asks for it,
   * but a model stuck in a loop ignores the request; the code does not.
   */
  let lastAction: LastAction | undefined

  async function handleTool(tool: ToolCall): Promise<unknown> {
    const key = actionKey(tool.name, tool.parameters)
    if (isRepeatedFailure(lastAction, key)) {
      return {
        error:
          "You repeated the exact action that just failed. Do not repeat it: read the window again, or try a different control, a different tool, or a different approach.",
      }
    }
    const result = await handleToolOnce(tool)
    const record = typeof result === "object" && result !== null ? (result as Record<string, unknown>) : undefined
    lastAction = { key, failed: Boolean(record && record.error) }
    return result
  }

  async function handleToolOnce(tool: ToolCall): Promise<unknown> {
    journalTools.push({
      name: tool.name,
      text: typeof tool.parameters.text === "string" ? tool.parameters.text.slice(0, 500) : "",
      at: Date.now(),
    })
    persistDraft()
    if (tool.name === "stay_silent") return { ok: true }
    if (tool.name === "end_the_call") {
      setTimeout(() => stop("the voice called end_the_call"), 800)
      return { ok: true }
    }
    if (tool.name === "recall_calls") {
      const query = typeof tool.parameters.query === "string" ? tool.parameters.query : ""
      return { matches: recallLines(loadCalls(), query, 12) }
    }
    if (tool.name === "peek") {
      const what = typeof tool.parameters.what === "string" ? tool.parameters.what : "changes"
      const client = deps.client()
      if (what === "runs") {
        return { working: askStartedAt > 0, lastCommand: lastCommand || null }
      }

      let branch: string | null = null
      const where = sessionDir ? { location: { directory: sessionDir } } : undefined
      try {
        const info = await client.vcs.get(where)
        branch = info.data.branch?.current ?? null
      } catch {
        branch = null
      }

      if (what === "branch") {
        return branch ? { branch } : { branch: null, note: "This folder is not a git repository." }
      }

      try {
        const status = await client.vcs.status(where)
        const files = (status.data ?? []).slice(0, 20).map((file) => ({
          path: file.file,
          status: file.status,
          added: file.additions,
          removed: file.deletions,
        }))
        if (files.length > 0) return { count: status.data?.length ?? 0, files, branch }

        // No git changes: either a clean tree or a folder that is not a repo.
        const listing = await client.rpc(Phonic).listFiles({ path: "", sessionID: activeSession })
        return {
          count: 0,
          files: [],
          branch,
          note: branch
            ? "No uncommitted changes."
            : "This folder is not a git repository, so here are its top-level names.",
          top: listing.entries.slice(0, 20).map((entry) => entry.name),
        }
      } catch {
        return { error: "Could not read the working copy." }
      }
    }
    if (tool.name === "web_lookup") {
      const query = typeof tool.parameters.query === "string" ? tool.parameters.query.trim() : ""
      if (!query) return { error: "The search was empty." }
      try {
        const found = await deps.client().rpc(Phonic).webSearch({ query })
        const results = found.results.slice(0, 5)
        if (results.length === 0) return { results: [], note: "No results. Try different words." }
        return { results }
      } catch {
        return { error: "The web search failed. Try again." }
      }
    }
    if (tool.name === "web_open") {
      const url = typeof tool.parameters.url === "string" ? tool.parameters.url.trim() : ""
      if (!url) return { error: "No address was given." }
      try {
        const page = await deps.client().rpc(Phonic).webFetch({ url })
        return { title: page.title, url: page.url, text: page.text.slice(0, 3000) }
      } catch {
        return { error: "That page could not be opened." }
      }
    }
    if (tool.name === "remember") {
      const text = typeof tool.parameters.text === "string" ? tool.parameters.text : ""
      const saved = rememberFact(text, scopeOf(sessionDir))
      if (!saved) return { error: "There was nothing to remember." }
      syncMemory()
      return { ok: true, remembered: saved.text, aboutThisProject: Boolean(saved.scope) }
    }
    if (tool.name === "forget") {
      const text = typeof tool.parameters.text === "string" ? tool.parameters.text : ""
      const removed = forgetFacts(text)
      if (removed > 0) syncMemory()
      return removed > 0
        ? { ok: true, removed }
        : { ok: false, note: "Nothing matched, so nothing was removed." }
    }
    if (tool.name === "recall_memory") {
      const facts = factsFor(scopeOf(sessionDir)).map((entry) => entry.text)
      return facts.length > 0 ? { facts } : { facts: [], note: "Nothing is saved for this project yet." }
    }
    if (tool.name === "list_sessions") {
      const limit = typeof tool.parameters.limit === "number" ? tool.parameters.limit : 12
      try {
        const sessions = await listSessions(deps.client(), limit)
        return {
          current: {
            id: activeSession ?? null,
            title: sessionTitle,
            folder: sessionDir.split(/[\\/]+/).filter(Boolean).pop() ?? "",
          },
          sessions: sessions.map((entry) => ({
            id: entry.id,
            title: entry.title,
            folder: entry.folder,
            minutesAgo:
              entry.updated > 0 ? Math.max(0, Math.round((Date.now() - entry.updated) / 60_000)) : null,
            current: entry.id === activeSession,
          })),
        }
      } catch {
        return { error: "Could not list the sessions." }
      }
    }
    if (tool.name === "read_session") {
      const query = typeof tool.parameters.session === "string" ? tool.parameters.session.trim() : ""
      if (!query) return { error: "No session was named." }
      const turns = typeof tool.parameters.turns === "number" ? tool.parameters.turns : 8
      try {
        const found = await resolveSession(deps.client(), query)
        if (!found) return { error: `No session matched "${query}". Call list_sessions to see the names.` }
        const history = await readSessionTurns(deps.client(), found.id, turns)
        // Keep what was read: a long answer summarised later would otherwise
        // forget the very thing the developer asked about.
        try {
          call?.note(
            [
              `You caught up on the session "${found.title}" in "${found.directory}".`,
              ...history.map(
                (turn) => `${turn.who === "user" ? "Developer" : "Assistant"}: ${turn.text}`,
              ),
            ].join("\n\n"),
          )
        } catch {
          // Grounding is a bonus.
        }
        return {
          session: { id: found.id, title: found.title, folder: found.folder },
          turns: history,
        }
      } catch {
        return { error: "That session could not be read." }
      }
    }
    if (tool.name === "use_session") {
      const query = typeof tool.parameters.session === "string" ? tool.parameters.session.trim() : ""
      if (!query) return { error: "No session was named." }
      try {
        const found = await resolveSession(deps.client(), query)
        if (!found) return { error: `No session matched "${query}". Call list_sessions to see the names.` }
        await switchSession(found.id)
        // Put the session into the conversation, not just into this result, so
        // the answer stays grounded after the turn is summarised away.
        try {
          call?.note(await sessionDigest(found.id, 12))
        } catch {
          // Grounding is a bonus; the switch itself already happened.
        }
        return {
          ok: true,
          session: { id: found.id, title: found.title, folder: found.folder },
          note: "This call now works in that session, and its recent history is in your context. You do not need to re-read it.",
        }
      } catch {
        return { error: "That session could not be opened." }
      }
    }
    if (tool.name === "look") {
      const target = typeof tool.parameters.target === "string" ? tool.parameters.target.trim().toLowerCase() : ""
      const rawPath = typeof tool.parameters.path === "string" ? tool.parameters.path.trim() : ""
      const window = typeof tool.parameters.window === "string" ? tool.parameters.window.trim() : ""
      const asked = typeof tool.parameters.question === "string" ? tool.parameters.question.trim() : ""
      const question = asked || "Describe what you see in plain words."
      const rpc = deps.client().rpc(Phonic)

      let file = ""
      let description = ""
      try {
        if (target === "video") {
          if (!rawPath) return { error: "No video was given." }
          const frames = await rpc.videoFrames({ path: rawPath, count: 6, sessionID: activeSession })
          if (!frames.path) return { error: frames.label || "That video could not be opened." }
          file = frames.path
          description = `a contact sheet of ${frames.frames} frames from a ${frames.duration.toFixed(1)} second video`
        } else if (target === "image") {
          if (!rawPath) return { error: "No image was given." }
          file = /^[a-zA-Z]:[\\/]/.test(rawPath) ? rawPath : `${sessionDir}\\${rawPath}`
          description = "an image"
        } else {
          const shot = await rpc.screenshot(window ? { window } : {})
          if (!shot.path) return { error: shot.label || "The screen could not be captured." }
          file = shot.path
          description = shot.label
        }
      } catch (error) {
        return { error: error instanceof Error ? error.message : "That could not be captured." }
      }

      const sessionID = activeSession ?? deps.sessionID()
      if (!sessionID) return { error: "No session is open to look with." }
      const uri = `file:///${file.replace(/\\/g, "/")}`
      try {
        const bridge = await import("../voice/bridge")
        const answer = await bridge.askSession({
          client: deps.client().session,
          sessionID,
          text: [
            `I am showing you ${description}. Answer out loud, for someone listening: ${question}`,
            "Reply in at most three short sentences, plain words, no lists, no code, no file paths.",
            "Only describe what you can actually see. If something is unclear or cut off, say so.",
          ].join(" "),
          files: [{ uri, name: "look.png" }],
          timeoutMs: 60_000,
          signal: abort?.signal,
        })
        if (answer.timedOut) return { error: "That picture took too long to read." }
        const spoken = bridge.speakable(answer.text) || bridge.loose(answer.text)
        if (spoken) return { text: spoken, saw: description }
        return { error: "Nothing could be made out of that picture." }
      } catch {
        return { error: "The picture could not be described." }
      }
    }
    if (tool.name === "hear") {
      const path = typeof tool.parameters.path === "string" ? tool.parameters.path.trim() : ""
      if (!path) return { error: "No file was given." }
      const wantsWords = tool.parameters.transcribe === true
      try {
        const report = await deps.client().rpc(Phonic).audioReport({ path, sessionID: activeSession })
        let transcript: string | undefined
        if (wantsWords) {
          try {
            const spoken = await deps.client().rpc(Phonic).transcribe({ path, sessionID: activeSession })
            transcript = spoken.text
          } catch {
            transcript = undefined
          }
        }
        return {
          text: transcript
            ? `${report.summary} It says: ${transcript}`
            : report.summary,
          duration: Math.round(report.duration * 10) / 10,
          loudness: report.loudness,
          peak: report.peak,
          silentSeconds: Math.round(report.silence * 10) / 10,
          clipping: report.clipped > 0,
          ...(transcript !== undefined ? { says: transcript } : {}),
        }
      } catch (error) {
        return { error: error instanceof Error ? error.message : "That file's audio could not be measured." }
      }
    }
    if (
      tool.name === "click" ||
      tool.name === "hold" ||
      tool.name === "scroll" ||
      tool.name === "type_text" ||
      tool.name === "press_key" ||
      tool.name === "focus_window"
    ) {
      const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? Math.round(value) : 0)
      // The model sees a downscaled picture, so a point it picks is in that
      // picture's coordinates. Scale it back, or every click lands 2.5x off.
      let x = number(tool.parameters.x)
      let y = number(tool.parameters.y)
      if (
        (tool.name === "click" || tool.name === "hold") &&
        frameWidth > 0 &&
        screenWidth > 0 &&
        x >= 0 &&
        y >= 0 &&
        x <= frameWidth + 2 &&
        y <= frameHeight + 2
      ) {
        x = screenLeft + Math.round((x * screenWidth) / frameWidth)
        y = screenTop + Math.round((y * screenHeight) / frameHeight)
      }
      const action =
        tool.name === "click"
          ? "click"
          : tool.name === "hold"
            ? "hold"
            : tool.name === "scroll"
              ? "scroll"
              : tool.name === "type_text"
                ? "type"
                : tool.name === "press_key"
                  ? "key"
                  : "focus"
      try {
        const result = await deps.client().rpc(Phonic).machine({
          action: action as "click" | "hold" | "type" | "key" | "focus" | "scroll",
          x,
          y,
          text: typeof tool.parameters.text === "string" ? tool.parameters.text : "",
          key: typeof tool.parameters.key === "string" ? tool.parameters.key : "",
          window: typeof tool.parameters.window === "string" ? tool.parameters.window : "",
          amount: number(tool.parameters.amount),
          count: number(tool.parameters.count) || 1,
          holdMs: number(tool.parameters.ms) || 600,
        })
        return result.ok ? { ok: true, note: result.note } : { error: result.note }
      } catch (error) {
        return { error: error instanceof Error ? error.message : "That did not work." }
      }
    }
    if (tool.name === "list_windows") {
      const result = await deps.client().rpc(Phonic).ui({ action: "windows" })
      const windows = (result.windows ?? []).slice(0, 12).map((entry) => entry.title)
      return windows.length > 0
        ? { windows, note: "These are the open windows, not what is in front." }
        : { error: "No windows could be listed." }
    }
    if (tool.name === "read_window") {
      const offset = typeof tool.parameters.offset === "number" ? Math.max(0, Math.trunc(tool.parameters.offset)) : 0
      const limit = 60
      const result = await deps.client().rpc(Phonic).ui({ action: "read", limit, offset })
      if (!result.elements || result.elements.length === 0) {
        if (result.hasMore === true) return { window: result.window ?? "", controls: [], note: "There are more controls past this page. Ask for the next page with offset." }
        return { error: result.note ?? "Nothing readable in the window in front." }
      }
      const total = typeof result.total === "number" ? result.total : offset + result.elements.length
      return {
        window: result.window ?? "",
        total,
        hasMore: result.hasMore === true,
        controls: result.elements.map((entry) =>
          `${entry.index}. ${entry.name} (${entry.kind}${entry.offscreen ? ", hidden" : ""}${entry.enabled ? "" : ", disabled"})`
        ),
        ...(result.hasMore === true
          ? { note: `Showing ${offset + result.elements.length} of ${total} controls. There are more; call read_window again with offset ${offset + result.elements.length}.` }
          : {}),
      }
    }
    if (tool.name === "press_control") {
      const name = typeof tool.parameters.name === "string" ? tool.parameters.name.trim() : ""
      const index = typeof tool.parameters.index === "number" ? Math.trunc(tool.parameters.index) : undefined
      if (!name && index === undefined) return { error: "No control was named." }
      const result = await deps.client().rpc(Phonic).ui({ action: "press", name, index })
      if (result.ok) return { ok: true, note: result.note }
      // Hand back the window as it is now, so the next try does not have to guess.
      let controls: string[] = []
      try {
        const fresh = await deps.client().rpc(Phonic).ui({ action: "read", limit: 20, offset: 0 })
        controls = (fresh.elements ?? [])
          .filter((entry) => entry.enabled)
          .slice(0, 15)
          .map((entry) => `${entry.index}. ${entry.name} (${entry.kind})`)
      } catch {
        // Without a listing the error still explains itself.
      }
      return {
        error: result.note ?? "That control could not be pressed.",
        ...(controls.length > 0 ? { controls } : {}),
      }
    }
    if (tool.name === "dictate") {
      const field = typeof tool.parameters.field === "string" ? tool.parameters.field.trim() : ""
      if (!field) return { error: "No field was named." }
      if (!lastUserSaid) return { error: "Nothing has been said yet to type." }
      // Use the developer's own words. If they wrapped them in an instruction,
      // keep only what came after the colon; if the line is itself the
      // instruction ("put that in the search box"), use the line before it.
      const spoken = lastUserSaid.replace(/\s+/g, " ").trim()
      const afterColon = spoken.includes(":") ? spoken.slice(spoken.lastIndexOf(":") + 1).trim() : ""
      const looksLikeInstruction = /\b(type|put|paste|write|enter|fill|drop)\b/i.test(spoken)
      const text =
        afterColon.length > 0
          ? afterColon
          : looksLikeInstruction && previousUserSaid.trim().length > 0
            ? previousUserSaid.replace(/\s+/g, " ").trim()
            : spoken
      const result = await deps.client().rpc(Phonic).ui({
        action: "set",
        name: field,
        text,
        index: typeof tool.parameters.index === "number" ? Math.trunc(tool.parameters.index) : undefined,
      })
      return result.ok
        ? { ok: true, typed: text.slice(0, 120), note: result.note }
        : { error: result.note ?? "That field could not be filled." }
    }
    if (tool.name === "set_field") {
      const name = typeof tool.parameters.name === "string" ? tool.parameters.name.trim() : ""
      const text = typeof tool.parameters.text === "string" ? tool.parameters.text : ""
      if (!name) return { error: "No field was named." }
      const index = typeof tool.parameters.index === "number" ? Math.trunc(tool.parameters.index) : undefined
      const result = await deps.client().rpc(Phonic).ui({ action: "set", name, text, index })
      return result.ok ? { ok: true, note: result.note } : { error: result.note ?? "That field could not be filled." }
    }
    if (tool.name === "browse_task") {
      const task = typeof tool.parameters.task === "string" ? tool.parameters.task.trim() : ""
      if (!task) return { error: "There was nothing to do." }
      const sessionID = activeSession ?? deps.sessionID()
      if (!sessionID) return { error: "No session is open." }
      try {
        const bridge = await import("../voice/bridge")
        const answer = await bridge.askSession({
          client: deps.client().session,
          sessionID,
          text: [
            `Use your browse tools to do this in the developer's real browser (their Chrome, through the browse extension): ${task}`,
            "If browse reports no browser connected, use OpenCode's own built-in browser tab instead, and say so.",
            ...(state.settings?.followAlong === false
              ? ["Work quietly in the background; the developer does not need to watch."]
              : ["The developer is watching: open the tab with keepVisible and keep it in front while you work, so they see each step."]),
            "Find elements by their name or role rather than clicking coordinates.",
            "Only say it is done if you can prove it (the page actually shows it). If you cannot confirm it, say you have not confirmed it and what you checked.",
            "When it is done, reply in one short sentence saying what you did and whether it worked.",
          ].join(" "),
          timeoutMs: 110_000,
          signal: abort?.signal,
        })
        if (answer.timedOut) {
          return { text: "The browser task is still running. Tell the user it is still going and that you will check back." }
        }
        const spoken = bridge.speakable(answer.text) || bridge.loose(answer.text)
        return spoken ? { text: spoken } : { text: "The browser task finished but said nothing." }
      } catch {
        return { error: "That browser task could not be run." }
      }
    }
    if (tool.name === "spawn_task") {
      const text = typeof tool.parameters.text === "string" ? tool.parameters.text.trim() : ""
      if (!text) return { error: "There was no instruction." }
      if (text.length > 2000) {
        return { error: "That instruction is too long. Keep it under 2000 characters." }
      }
      const parent = activeSession ?? deps.sessionID()
      if (!parent) return { error: "No session is open to start it from." }
      try {
        const client = deps.client() as unknown as {
          session: {
            create(input: { parentID: string; title?: string }): Promise<{ id?: string; data?: { id?: string } }>
            prompt(input: { sessionID: string; text: string }): Promise<unknown>
          }
        }
        const created = await client.session.create({
          parentID: parent,
          title: text.replace(/\s+/g, " ").slice(0, 60),
        })
        const childID = created?.id ?? created?.data?.id
        if (!childID) return { error: "The background session could not be created." }
        await client.session.prompt({ sessionID: childID, text })
        children.set(childID, {
          title: text.replace(/\s+/g, " ").slice(0, 60),
          startedAt: Date.now(),
        })
        startChildWatch()
        return {
          ok: true,
          session: childID,
          note: "It is running in its own session now. Tell the developer it has started and that you will report when it finishes.",
        }
      } catch {
        return { error: "That background job could not be started." }
      }
    }
    if (tool.name === "list_files") {
      const path = typeof tool.parameters.path === "string" ? tool.parameters.path.trim() : ""
      try {
        return await deps.client().rpc(Phonic).listFiles({ path, sessionID: activeSession })
      } catch {
        return { error: "That folder could not be listed." }
      }
    }
    if (tool.name === "read_file") {
      const path = typeof tool.parameters.path === "string" ? tool.parameters.path.trim() : ""
      if (!path) return { error: "No file was given." }
      const fromLine = typeof tool.parameters.from_line === "number" ? tool.parameters.from_line : 1
      const maxLines = typeof tool.parameters.max_lines === "number" ? tool.parameters.max_lines : 200
      try {
        return await deps.client().rpc(Phonic).readFile({ path, fromLine, maxLines, sessionID: activeSession })
      } catch (error) {
        return { error: error instanceof Error ? error.message : "That file could not be read." }
      }
    }
    if (tool.name === "run_command") {
      const command = typeof tool.parameters.command === "string" ? tool.parameters.command.trim() : ""
      if (!command) return { error: "No command was given." }
      const timeoutSeconds =
        typeof tool.parameters.timeout_seconds === "number" ? tool.parameters.timeout_seconds : 60
      try {
        return await deps.client().rpc(Phonic).runCommand({
          command,
          timeoutSeconds,
          sessionID: activeSession,
        })
      } catch (error) {
        return { error: error instanceof Error ? error.message : "That command could not be run." }
      }
    }
    if (tool.name !== "ask_opencode") return { error: `Unknown tool: ${tool.name}` }

    const raw = tool.parameters.text
    const text = typeof raw === "string" ? raw.trim() : ""
    if (!text) return { error: "The question was empty." }
    if (text.length > 2000) {
      return { error: "The question is too long. Ask the user to shorten it to under 2000 characters." }
    }

    const sessionID = activeSession ?? deps.sessionID()
    if (!sessionID) return { error: "No session is open." }

    askStartedAt = Date.now()
    lastProgressAt = Date.now()
    progressStage = 0
    lastActivityLabel = ""

    try {
      const bridge = await import("../voice/bridge")
      const answer = await bridge.askSession({
        client: deps.client().session,
        sessionID,
        text,
        timeoutMs: 170_000,
        signal: abort?.signal,
      })
      if (answer.timedOut) {
        // The work did not stop when we stopped waiting: the session is still
        // running. Saying "no answer" made the caller think it had failed.
        return {
          text: "The coding session is still working on it. It keeps going without us, so tell the user it is still running and offer to check again in a moment.",
          stillRunning: true,
        }
      }
      const spoken = bridge.speakable(answer.text)
      if (spoken) return { text: spoken }
      const plain = bridge.loose(answer.text)
      if (plain) return { text: plain }
      // The session worked but wrote no prose: report the footprint instead of silence.
      try {
        const status = await deps.client().vcs.status(
          sessionDir ? { location: { directory: sessionDir } } : undefined,
        )
        const count = status.data?.length ?? 0
        if (count > 0) {
          return { text: `The session finished. ${count} ${count === 1 ? "file" : "files"} changed.` }
        }
      } catch {
        // Fall through to the plain message.
      }
      return { text: "The session finished but had nothing to say out loud." }
    } catch {
      return { error: "The coding session could not answer." }
    } finally {
      askStartedAt = 0
    }
  }

  function startTimers() {
    stopTimer()
    timer = setInterval(() => {
      if (startedAt === 0) return
      const seconds = Math.floor((Date.now() - startedAt) / 1000)
      setState({
        elapsed: seconds,
        micLevel: microphone?.level() ?? 0,
        outputLevel: player?.level() ?? 0,
      })
      const limit = state.settings?.maxMinutes ?? 0
      // Two minutes before the cap, say so and write down where we are: a call
      // that ends at the limit otherwise leaves nothing for the next one.
      if (limit > 0 && !capWarned && seconds >= limit * 60 - 120) {
        capWarned = true
        saveMemorySummary()
        flushDraft()
        saveCallStateWorkOrder("checkpoint")
        sayNews("Two minutes left on the call. I've saved where we are.")
      }
      // With no cap configured (the default), a long call still deserves a
      // checkpoint. Every ten minutes the session is handed the tail so the
      // state file stays current without waiting for a hang-up.
      if (seconds >= nextCheckpointAt) {
        nextCheckpointAt = seconds + 600
        saveCallStateWorkOrder("checkpoint")
      }
      // A microphone that is open but hearing nothing is the worst failure: the
      // call looks alive and the other end gets silence. Say so. A muted mic
      // is a choice, not a fault, so it never counts here.
      if (microphone && !state.muted) {
        const level = microphone.level()
        if (level < 0.004) {
          silentTicks += 1
        } else {
          silentTicks = 0
        }
        if (silentTicks === 16 && !silentWarned) {
          silentWarned = true
          try {
            console.log("[phonic-voice] microphone is silent; check the input device")
          } catch {
            // Logging must never break a call.
          }
          setState("failure", {
            kind: "microphone-silent",
            message:
              "The microphone is open but hearing nothing. Check which input device is selected, or plug the headset back in.",
          })
        }
      }
      // Gemini only: when the caller has gone quiet after speaking, say the turn
      // is over. Its own detection usually handles this, but a turn left open for
      // minutes is what the long test kept hitting.
      // Snappy server detection now ends most turns in ~350 ms; this is the
      // backstop. "Quiet" is relative to the room's own noise floor, so a fan or
      // music no longer holds the turn open, and it fires after 1 s, not 1.5 s.
      // Not on Gemini push-to-talk: the release ends the turn there.
      if (call && "endTurn" in call && !(engineUsed === "gemini" && pushToTalk())) {
        const level = microphone?.level() ?? 0
        quietFloor = level < quietFloor ? quietFloor * 0.8 + level * 0.2 : quietFloor * 0.995 + level * 0.005
        if (level < Math.max(0.015, quietFloor * 2.5)) {
          quietTicks += 1
        } else {
          quietTicks = 0
          spokeSinceTurnEnd = true
        }
        // Patient (default) waits 1.5 s, snappy 1 s; a trailing "um" adds 1 s.
        const neededTicks = backstopTicks(state.settings?.geminiTurnTaking, endsWithFiller(geminiUserPartial))
        if (quietTicks >= neededTicks && spokeSinceTurnEnd) {
          spokeSinceTurnEnd = false
          try {
            ;(call as unknown as { endTurn(): void }).endTurn()
          } catch {
            // A failed hint is harmless; the server detects it anyway.
          }
        }
      }
      // While a delegated task runs, say where it is every ~25 seconds.
      // Not on Gemini (contract O1): the ticker is Phonic-only; Gemini narrates
      // its own background work and ask_opencode answers WHEN_IDLE.
      if (engineUsed !== "gemini" && engineUsed !== "grok" && askStartedAt > 0 && Date.now() - lastProgressAt > 25_000) {
        lastProgressAt = Date.now()
        progressStage += 1
        const line =
          progressStage <= 1
            ? "Still working on it."
            : progressStage === 2
              ? "Making progress."
              : "Almost there."
        sayNews(line)
      }
      if (limit > 0 && seconds >= limit * 60) {
        release(true, `reached the ${limit} minute limit`)
        startedAt = 0
        setState({
          phase: "idle",
          activity: "quiet",
          failure: { kind: "max-minutes", message: `The call ended at your ${limit} minute limit.` },
        })
      }
      // Phonic: a finished job is told once the call is quiet.
      if (engineUsed === "phonic") drainPhonicNews()
    }, 250)
  }

  async function start(requested?: string) {
    if (starting) return
    if (state.phase !== "idle" && state.phase !== "failed") return

    const sessionID = requested ?? deps.sessionID() ?? activeSession
    if (!sessionID) {
      setState({
        phase: "failed",
        failure: { kind: "session", message: "Open a session before starting a voice call." },
      })
      return
    }

    starting = true
    activeSession = sessionID
    capWarned = false
    lastStateOrderAt = 0
    stateOrderTurns = 0
    nextCheckpointAt = 600
    // Keep the flag when this start is the Gemini fallback itself, so the switch
    // is announced and the fallback cannot loop; a normal start clears it.
    if (forceEngine === undefined) {
      switchedToPhonic = false
      fallbackFrom = "gemini"
      // Gemini only: a fresh call gets its own single retry and key check; a
      // retry keeps what the check already learned.
      geminiRetried = false
      geminiPhonicKey = undefined
      geminiKeyCheck = undefined
      geminiFailureHeld = undefined
    }
    geminiUserPartial = ""
    geminiBargeIn.reset()
    silentTicks = 0
    silentWarned = false
    await pullMemory()
    const prior = latestCall(sessionID)
    // A Grok conversation id is only for Grok; Phonic never gets one.
    const resumable =
      prior && prior.conversationId && prior.engine !== "grok" && Date.now() - (prior.endedAt ?? prior.startedAt) < 30_000
        ? prior.conversationId
        : undefined
    const resumableGrok =
      // xAI keeps a conversation's history 30 minutes after the last activity; resume within 25.
      prior && prior.engine === "grok" && prior.conversationId && Date.now() - (prior.endedAt ?? prior.startedAt) < 25 * 60_000
        ? prior.conversationId
        : undefined
    // Gemini has no conversation id, but its resumption handle does the same job.
    const resumableHandle =
      prior && prior.resumeHandle && Date.now() - (prior.endedAt ?? prior.startedAt) < 30_000
        ? prior.resumeHandle
        : undefined
    release(true, "a new call is starting")

    const controller = new AbortController()
    abort = controller
    startedAt = 0
    setMeasuredCost(0)
    setGrokUsage(undefined)
    setIdleParked(false)
    lastAction = undefined
    setState({
      phase: "connecting",
      activity: "quiet",
      captions:
        resumable && prior
          ? prior.turns.map((turn) => ({ role: turn.role, text: turn.text, final: true }))
          : [],
      muted: false,
      elapsed: 0,
      failure: undefined,
      micLevel: 0,
      outputLevel: 0,
    })
    // Grok resumes xAI's own conversation for 25 minutes: show where it was.
    if (!resumable && resumableGrok && prior) setState("captions", prior.turns.map((turn) => ({ role: turn.role, text: turn.text, final: true })))

    try {
      const rpc = deps.client().rpc(Phonic)
      // Settings decide which engine runs the call. Phonic needs a token and its
      // stored agent; Gemini needs a single-use token and its own output rate.
      let settings = state.settings
      if (!settings) {
        try {
          settings = await rpc.settings({})
          setState("settings", settings)
        } catch {
          settings = undefined
        }
      }
      const engine: "phonic" | "gemini" | "grok" =
        forceEngine ?? (settings?.engine === "grok" ? "grok" : settings?.engine === "phonic" ? "phonic" : "gemini")
      forceEngine = undefined
      engineUsed = engine
      setEngineSignal(engine)
      setPushToTalk((engine === "grok" && settings?.grokTurnMode !== "vad") || (engine === "gemini" && geminiPushToTalk(settings?.geminiTurnTaking)))
      setTalking(false)
      try {
        console.log("[phonic-voice] engine:", engine)
      } catch {
        // Logging must never break a call.
      }
      // Gemini only: learn whether a Phonic key is saved, so a failed call
      // never "falls back" to a Phonic that cannot start. Never blocks the call.
      if (engine === "gemini" && geminiPhonicKey === undefined && geminiKeyCheck === undefined) {
        geminiKeyCheck = rpc
          .geminiFallbackReady({})
          .then((ready) => {
            geminiPhonicKey = ready.phonicKey
          })
          .catch(() => {
            geminiPhonicKey = undefined
          })
      }
      const [token, agent] = await Promise.all([
        engine === "gemini" ? rpc.geminiToken({}) : engine === "grok" ? rpc.grokToken({}) : rpc.token({ ttlSeconds: 300 }),
        rpc.agent({}),
      ])
      if (controller.signal.aborted) return
      if (engine === "grok") {
        // The server never throws for a bad key (a thrown RPC reaches the window as a bare
        // HTTP 500), so a problem arrives as data with a plain sentence.
        const minted = token as { token?: string; problem?: string; detail?: string }
        if (!minted.token) {
          throw Object.assign(new Error(minted.detail || "No xAI key found. Set XAI_API_KEY, then try again."), {
            grokProblem: minted.problem || "no_key",
          })
        }
      }

      try {
        const info = await getSession(deps.client(), sessionID)
        sessionDir = info?.directory ?? ""
        sessionTitle = info?.title ?? ""
      } catch {
        sessionDir = ""
        sessionTitle = ""
      }
      try {
        console.log(
          "[phonic-voice] session:",
          sessionTitle || "(untitled)",
          "dir:",
          sessionDir || "(unknown)",
        )
      } catch {
        // Logging must never break a call.
      }

      // The standing state file is read by the server (the window has no fs),
      // so it can ride in the prompt instead of needing a sandbox detour.
      let stateFile = ""
      if (sessionDir) {
        try {
          const stored = await rpc.callState({ sessionDir })
          stateFile = typeof stored.text === "string" ? stored.text : ""
        } catch {
          stateFile = ""
        }
      }
      const basePrompt = callPrompt(agent.prompt, sessionTitle, sessionDir, sessionID, stateFile)
      // Extra engine rules per engine; Phonic's (phonic-tuning.ts) ride in its conversation prompt.
      const systemPrompt =
        engine === "gemini"
          ? `${basePrompt}\n\n${geminiPersona({ pushToTalk: geminiPushToTalk(settings?.geminiTurnTaking) })}`
          : engine === "grok"
            ? `${basePrompt}\n\n${GROK_PERSONA}`
            : `${basePrompt}\n\n${PHONIC_PERSONA}`

      const [phonic, audio] = await Promise.all([import("../voice/phonic"), import("../voice/audio")])
      if (controller.signal.aborted) return

      // Gemini returns audio at 24 kHz; Phonic's rate comes from its agent.
      const outputRate = engine === "gemini" || engine === "grok" ? 24_000 : agent.sampleRate
      // Gemini gets its own short playback lead; Phonic keeps the measured one.
      player =
        engine === "gemini" || engine === "grok"
          ? audio.createPlayer(outputRate, noteGap, noteAudioState, "gemini")
          : audio.createPlayer(outputRate, noteGap, noteAudioState)
      inputRate = agent.sampleRate
      microphone = await audio.startMicrophone(
        (frame) => queueMicFrame(frame),
        { sampleRate: inputRate, deviceId: getInputDeviceId() || undefined, onLate: noteLate },
      )
      if (controller.signal.aborted) {
        microphone.stop()
        microphone = undefined
        player.stop()
        player = undefined
        return
      }
      microphone.setMuted(state.muted)

      const handlers = {
        onAudio: (chunk: string) => {
          lastAudioAt = Date.now()
          // Grok: metered through the caption pacer, which hands it to the player.
          // Gemini too: the same pacing keeps its captions with its sound.
          if ((engineUsed === "grok" || engineUsed === "gemini") && grokPacer) grokPacer.audio(chunk)
          else player?.push(chunk)
        },
        onEvent: handleEvent,
        onTool: handleTool,
      }
      // Grok only: an ask that outlasts its wait is watched to the end and told (grokTool).
      const grokHandlers = { ...handlers, onTool: grokTool }

      if (engine === "grok") {
        const grok = await import("../voice/grok")
        const grokToken = token as { token: string }
        grokPacer?.stop()
        grokPacer = createCaptionPacer({
          now: () => Date.now(),
          play: (chunk) => player?.push(chunk),
          show: (transcript) => applyTranscript(transcript),
          setInterval: (fn, ms) => setInterval(fn, ms),
          clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
        })
        call = grok.startGrok({
          token: grokToken.token,
          refreshToken: async () => (await rpc.grokToken({})).token || grokToken.token,
          onUsage: (usage) => setGrokUsage({ seconds: usage.seconds, source: usage.source, usd: usage.usd }),
          onParked: (parked) => setIdleParked(parked),
          ...(resumableGrok ? { resumeConversationId: resumableGrok } : {}),
          systemPrompt,
          tools: inlineTools(),
          voice: settings?.grokVoice,
          turnMode: settings?.grokTurnMode === "vad" ? "vad" : "ptt",
          idleHangupMs: Math.round((settings?.grokIdleMinutes ?? 3) * 60_000),
          inputRate,
          // Says where the last call stopped when there is one, instead of asking what the work is.
          greeting: grokGreeting(loadCalls(), sessionID, sessionDir),
          recap: async () => {
            let freshState = stateFile
            if (sessionDir) {
              try {
                const stored = await Promise.race([
                  rpc.callState({ sessionDir }),
                  new Promise<never>((_, reject) => setTimeout(() => reject(new Error("slow")), 2_000)),
                ])
                freshState = typeof stored.text === "string" ? stored.text : freshState
              } catch {
                // Keep the copy from the start of the call.
              }
            }
            return geminiRecap({
              turns: journalTurns,
              stateFile: freshState,
              jobs: [...children.values()].map((job) => job.title),
              askRunning: askStartedAt > 0,
            })
          },
          handlers: grokHandlers,
          signal: controller.signal,
        })
        // Work from the last call that never got told (results that came in after it ended,
        // jobs still running then): tell the results now and keep watching the jobs.
        const carried = loadCarry(storageOrUndefined(), sessionID)
        if (carried.results.length > 0 || carried.jobs.length > 0) {
          saveCarry(storageOrUndefined(), sessionID, { results: [], jobs: [] })
          for (const job of carried.jobs) {
            children.set(job.id, { title: job.title, startedAt: job.startedAt })
            if (job.main) grokMainJobs.add(job.id)
          }
          if (carried.jobs.length > 0) startChildWatch()
          const handle = call as unknown as { report?: (text: string) => void }
          for (const result of carried.results) handle.report?.(`(From before this call) ${result.text}`)
          try {
            console.log("[phonic-voice] grok carried over:", carried.results.length, "results,", carried.jobs.length, "jobs")
          } catch {
            // Logging must never break a call.
          }
        }
      } else if (engine === "gemini") {
        const gemini = await import("../voice/gemini")
        const geminiToken = token as { token: string }
        sharing = settings?.shareScreen === true
        // Gemini: the same caption pacing as Grok (both speak 24 kHz PCM).
        grokPacer?.stop()
        grokPacer = createCaptionPacer({
          now: () => Date.now(),
          play: (chunk) => player?.push(chunk),
          show: (transcript) => applyTranscript(transcript),
          setInterval: (fn, ms) => setInterval(fn, ms),
          clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
        })
        const geminiPtt = geminiPushToTalk(settings?.geminiTurnTaking)
        const sentienceBridge = await loadSentienceBridge((input) => rpc.sentience(input))
        call = gemini.startGemini({
          token: geminiToken.token,
          refreshToken: async () => (await rpc.geminiToken({})).token,
          ...(resumableHandle ? { resumeHandle: resumableHandle } : {}),
          ...(sentienceBridge ? { sentience: sentienceBridge } : {}),
          systemPrompt,
          tools: inlineTools(),
          voice: settings?.geminiVoice,
          thinking: settings?.thinking,
          search: settings?.search,
          turnTaking: settings?.geminiTurnTaking ?? "ptt",
          turnMode: geminiPtt ? "ptt" : "vad",
          idleHangupMs: geminiIdleHangupMs(settings),
          onParked: (parked) => setIdleParked(parked),
          // Says where the last call stopped when there is one (the Grok r3 greeting).
          greeting: grokGreeting(loadCalls(), sessionID, sessionDir),
          // A rejoined session gets the open jobs, the state file's head and the
          // newest twenty turns (3,000 characters), not just ten short lines.
          // The call-state file is re-read at each rejoin (2 s cap), not reused
          // from the start of the call.
          recap: async () => {
            let freshState = stateFile
            if (sessionDir) {
              try {
                const stored = await Promise.race([
                  rpc.callState({ sessionDir }),
                  new Promise<never>((_, reject) => setTimeout(() => reject(new Error("slow")), 2_000)),
                ])
                freshState = typeof stored.text === "string" ? stored.text : freshState
              } catch {
                // Keep the copy from the start of the call.
              }
            }
            return geminiRecap({
              turns: journalTurns,
              stateFile: freshState,
              jobs: [...children.values()].map((job) => job.title),
              askRunning: askStartedAt > 0,
            })
          },
          ...(settings?.shareScreen
            ? {
                frames: async () => {
                  try {
                    const frame = await rpc.screenFrame({ maxWidth: 768, quality: 70 })
                    // Remember both sizes: the model sees the small one but
                    // clicks land in the real one.
                    frameWidth = frame.width
                    frameHeight = frame.height
                    screenWidth = frame.screenWidth
                    screenHeight = frame.screenHeight
                    screenLeft = frame.screenLeft
                    screenTop = frame.screenTop
                    // A still screen is the same picture again, and every frame
                    // is billed. Send one only when it changed, plus a slow
                    // heartbeat so a fresh session still gets a view.
                    const now = Date.now()
                    if (frame.jpeg === lastFrameJpeg && now - lastFrameAt < FRAME_HEARTBEAT_MS) return null
                    lastFrameJpeg = frame.jpeg
                    lastFrameAt = now
                    return frame.jpeg
                  } catch {
                    return null
                  }
                },
              }
            : {}),
          // An ask that outlasts its wait is watched to the end and told (as on Grok).
          handlers: grokHandlers,
          signal: controller.signal,
        })
        // Gemini: work from the last Gemini call that never got told is told now; its jobs are watched again.
        const geminiCarried = loadCarry(carryStorage(), sessionID)
        if (geminiCarried.results.length > 0 || geminiCarried.jobs.length > 0) {
          saveCarry(carryStorage(), sessionID, { results: [], jobs: [] })
          for (const job of geminiCarried.jobs) {
            children.set(job.id, { title: job.title, startedAt: job.startedAt })
            if (job.main) grokMainJobs.add(job.id)
          }
          if (geminiCarried.jobs.length > 0) startChildWatch()
          const handle = call as unknown as { report?: (text: string) => void }
          for (const result of geminiCarried.results) handle.report?.(`(From before this call) ${result.text}`)
          try {
            console.log("[phonic-voice] gemini carried over:", geminiCarried.results.length, "results,", geminiCarried.jobs.length, "jobs")
          } catch {
            // Logging must never break a call.
          }
        }
      } else {
        const phonic = await import("../voice/phonic")
        const phonicToken = token as { token: string }
        call = phonic.startCall({
          token: phonicToken.token,
          refreshToken: async () => (await rpc.token({ ttlSeconds: 3600 })).token,
          agent: agent.agentName,
          systemPrompt,
          ...(resumable ? { resumeConversationId: resumable } : {}),
          // Where the last call stopped, when there is one. The plain first-call line is not sent, so the agent's own welcome plays as before.
          ...phonicGreetingOption(grokGreeting(loadCalls(), sessionID, sessionDir)),
          tools: inlineTools(),
          handlers,
          signal: controller.signal,
        })
        // Phonic: what the last Phonic call left (unspoken results, unfinished jobs) is told and watched again.
        const phonicCarried = loadCarry(phonicCarryStorage(storageOrUndefined()), sessionID)
        if (phonicCarried.results.length > 0 || phonicCarried.jobs.length > 0) {
          saveCarry(phonicCarryStorage(storageOrUndefined()), sessionID, { results: [], jobs: [] })
          for (const job of phonicCarried.jobs) children.set(job.id, { title: job.title, startedAt: job.startedAt })
          if (phonicCarried.jobs.length > 0) startChildWatch()
          for (const result of phonicCarried.results) queuePhonicNews(`(From before this call) ${result.text}`)
          try {
            console.log("[phonic-voice] phonic carried over:", phonicCarried.results.length, "results,", phonicCarried.jobs.length, "jobs")
          } catch {
            // Logging must never break a call.
          }
        }
      }

      startedAt = Date.now()
      journalStartedAt = startedAt
      journalSession = sessionID
      journalTurns = []
      journalTools = []
      startTimers()
      if (switchedToPhonic && engineUsed === "phonic") {
        // Say it, so nobody wonders why the voice changed (not on a Gemini retry).
        setTimeout(() => {
          call?.say(`${fallbackFrom === "grok" ? "Grok" : "Gemini"} dropped, so I've moved us onto Phonic. We can carry on.`)
        }, 2_500)
      }
      watcher = new AbortController()
      lastNewsAt = 0
      void watchSession(sessionID, watcher.signal)

      try {
        const settings = await rpc.settings({})
        setState("settings", settings)
      } catch {
        // A call can run without settings; the store keeps the last known values.
      }
    } catch (error) {
      if (!controller.signal.aborted) failFromError(error)
    } finally {
      starting = false
    }
  }

  function stop(why = "hung up from the window") {
    if (state.phase === "idle" || state.phase === "failed") {
      if (!call && !microphone && !player) return
    }
    setState("phase", "ending")
    release(true, why)
    startedAt = 0
    setState({ phase: "idle", activity: "quiet", elapsed: 0, muted: false, failure: undefined })
  }

  function mute(next: boolean) {
    setState("muted", next)
    microphone?.setMuted(next)
    call?.mute(next)
    if (next && talking()) setTalking(false)
  }

  /** Grok push-to-talk: hold starts the caller's turn (and cuts a reply), release sends it. */
  function pttPress() {
    if (!pushToTalk() || talking() || !call || state.muted) return
    const grok = call as unknown as { pttPress?: () => void }
    if (typeof grok.pttPress !== "function") return
    player?.flush()
    grokPacer?.flush()
    grokTurnSlot = undefined
    grok.pttPress()
    setTalking(true)
  }

  /** Grok: where the caller's released turn belongs, so its late transcript lands before the reply. */
  let grokTurnSlot: { caption: number; journal: number } | undefined

  function pttRelease() {
    if (!talking()) return
    setTalking(false)
    if (engineUsed === "grok" || engineUsed === "gemini") grokTurnSlot = { caption: state.captions.length, journal: journalTurns.length }
    const grok = call as unknown as { pttRelease?: () => void }
    if (call && typeof grok.pttRelease === "function") grok.pttRelease()
  }

  function toggleMute() {
    mute(!state.muted)
  }

  function send(text: string) {
    const line = text.trim()
    if (!line) return
    call?.say(line)
  }

  function applyVoice(voice: string, speed: number) {
    call?.applyVoice(voice, speed)
  }

  /** Swaps the microphone mid-call without dropping it. */
  async function applyDevice(deviceId: string) {
    if (!microphone) return
    try {
      const audio = await import("../voice/audio")
      microphone.stop()
      microphone = await audio.startMicrophone(
        (frame) => queueMicFrame(frame),
        { sampleRate: inputRate, deviceId: deviceId || undefined, onLate: noteLate },
      )
      microphone.setMuted(state.muted)
    } catch {
      // The old track is gone; the next call picks the new device up.
      microphone = undefined
      setState("failure", {
        kind: "microphone",
        message: "Could not switch microphone. Pick another device or restart the call.",
      })
    }
  }

  async function retry() {
    await start(activeSession ?? deps.sessionID())
  }

  function loadSettings(): Promise<VoiceSettings> {
    if (state.settings) return Promise.resolve(state.settings)
    if (!settingsTask) {
      settingsTask = deps
        .client()
        .rpc(Phonic)
        .settings({})
        .then((settings) => {
          setState("settings", settings)
          return settings
        })
        .finally(() => {
          settingsTask = undefined
        })
    }
    return settingsTask
  }

  async function saveSettings(next: VoiceSettings) {
    await deps.client().rpc(Phonic).saveSettings(next)
    setState("settings", next)
    if (state.phase === "live") applyVoice(next.voice, next.speed)
  }

  function dispose() {
    release(true, "the plugin was unloaded (window reload or plugin restart)")
    stopTimer()
    startedAt = 0
  }

  return {
    phase: () => state.phase,
    activity: () => state.activity,
    captions: () => state.captions,
    muted: () => state.muted,
    elapsed: () => state.elapsed,
    cost,
    failure: () => state.failure,
    settings: () => state.settings,
    micLevel: () => state.micLevel,
    outputLevel: () => state.outputLevel,
    sessionID: () => activeSession,
    active: () => state.phase !== "idle" && state.phase !== "failed",
    live: () => state.phase === "live" || state.phase === "reconnecting",
    sharingScreen,
    engine: () => engineSignal(),
    pushToTalk: () => pushToTalk() && (state.phase === "live" || state.phase === "reconnecting" || state.phase === "connecting"),
    talking,
    pttPress,
    pttRelease,
    idleParked: () => idleParkedSignal() && pushToTalk(),
    billedSeconds: () => grokUsageSignal()?.seconds,
    billedEstimated: () => grokUsageSignal()?.source !== "xai",
    start,
    stop,
    toggleMute,
    mute,
    send,
    applyVoice,
    applyDevice,
    retry,
    loadSettings,
    saveSettings,
    dispose,
  }
}
