import { createSignal, onCleanup, onMount } from "solid-js"
import { Phonic } from "../rpc"
import type { VoiceSettings } from "../rpc"
import type { VoiceStore } from "./state"

/**
 * Grok push-to-talk, UI side. This file only reads settings and calls the
 * store's push-to-talk methods from the Grok interface contract; it never sees
 * a key or token. The xAI key stays in the server plugin (grokToken RPC).
 */

export type VoiceEngine = "phonic" | "gemini" | "grok"
export type GrokTurnMode = "ptt" | "vad"

/** Settings fields the Grok engine adds (present in the installed source). */
export interface GrokSettingsFields {
  grokTurnMode?: string
  grokVoice?: string
  pttKey?: string
  grokIdleMinutes?: number
}

/**
 * Store/RPC additions for round 2. All optional: the UI uses them when the
 * engine owner exposes them and falls back to the existing RPCs otherwise.
 */
export interface GrokStoreFields {
  engine?: () => string
  pushToTalk?: () => boolean
  talking?: () => boolean
  pttPress?: () => void
  pttRelease?: () => void
  /** Proposed: true while the Grok socket is parked after an idle hang-up (the next press redials). */
  idleParked?: () => boolean
  /** Proposed: billed audio seconds of this call, when xAI reports usage.billable_audio_seconds. */
  billedSeconds?: () => number | undefined
  /** True when billedSeconds is the local estimate, not xAI's report. */
  billedEstimated?: () => boolean
}

/** Proposed RPC `engineReadiness({})`: which engines have a usable key. Never returns a key. */
export interface EngineReadiness {
  grok?: boolean
  gemini?: boolean
  phonic?: boolean
}

type GrokSettings = VoiceSettings & GrokSettingsFields
type GrokStore = VoiceStore & GrokStoreFields

export const DEFAULT_PTT_KEY = "Space"
export const DEFAULT_GROK_VOICE = "eve"
export const DEFAULT_GROK_IDLE_MINUTES = 3
export const MIN_GROK_IDLE_MINUTES = 1
export const MAX_GROK_IDLE_MINUTES = 30

function grokSettings(settings: VoiceSettings | undefined): GrokSettings | undefined {
  return settings as GrokSettings | undefined
}

/** The saved engine choice. Anything unknown is the default, Gemini. */
export function savedEngine(settings: VoiceSettings | undefined): VoiceEngine {
  const engine = settings?.engine
  if (engine === "phonic" || engine === "grok") return engine
  return "gemini"
}

export function grokTurnMode(settings: VoiceSettings | undefined): GrokTurnMode {
  return grokSettings(settings)?.grokTurnMode === "vad" ? "vad" : "ptt"
}

export function grokVoice(settings: VoiceSettings | undefined): string {
  const voice = grokSettings(settings)?.grokVoice
  return typeof voice === "string" && voice.trim() ? voice.trim() : DEFAULT_GROK_VOICE
}

export function pttKey(settings: VoiceSettings | undefined): string {
  const key = grokSettings(settings)?.pttKey
  return typeof key === "string" && key.trim() ? key.trim() : DEFAULT_PTT_KEY
}

/**
 * Idle hang-up minutes. The UI offers 1..30, plus 0 = never (the server keeps
 * 0). Anything invalid falls back to the default (3).
 */
export function grokIdleMinutes(settings: VoiceSettings | undefined): number {
  const value = grokSettings(settings)?.grokIdleMinutes
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_GROK_IDLE_MINUTES
  if (value === 0) return 0
  return Math.min(MAX_GROK_IDLE_MINUTES, Math.max(MIN_GROK_IDLE_MINUTES, Math.round(value)))
}

export function normalizeIdleChoice(value: string): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return DEFAULT_GROK_IDLE_MINUTES
  if (parsed === 0) return 0
  return Math.min(MAX_GROK_IDLE_MINUTES, Math.max(MIN_GROK_IDLE_MINUTES, Math.round(parsed)))
}

/** Returns a copy of `settings` with Grok fields set, typed as VoiceSettings for the existing save RPC. */
export function withGrokSettings(settings: VoiceSettings, fields: GrokSettingsFields & { engine?: VoiceEngine }): VoiceSettings {
  const next: GrokSettings = { ...settings, ...fields }
  return next
}

/** The engine of the current or last call, from the store when it offers it, else from settings. */
export function callEngine(voice: VoiceStore): VoiceEngine {
  const fromStore = (voice as GrokStore).engine
  if (typeof fromStore === "function") {
    const engine = fromStore()
    if (engine === "phonic" || engine === "gemini" || engine === "grok") return engine
  }
  return savedEngine(voice.settings())
}

/**
 * Whether the current call is a Grok call in push-to-talk mode, from settings
 * and the store's engine(). Used for display only.
 */
function grokPttConfigured(voice: VoiceStore): boolean {
  return callEngine(voice) === "grok" && grokTurnMode(voice.settings()) === "ptt"
}

/**
 * Whether to show the hold-to-talk button: a Grok PTT call that is connecting,
 * live or reconnecting, so "Connecting…" is visible while it dials.
 */
export function pushToTalkShown(voice: VoiceStore): boolean {
  if (!voice.active()) return false
  const store = voice as GrokStore
  if (typeof store.pushToTalk === "function" && store.pushToTalk() === true) return true
  return grokPttConfigured(voice)
}

/**
 * Whether a hold may start a turn: only while the call is live (or
 * reconnecting). The store's pushToTalk() is authoritative when present.
 */
export function pushToTalkActive(voice: VoiceStore): boolean {
  if (!voice.live()) return false
  const store = voice as GrokStore
  if (typeof store.pushToTalk === "function") return store.pushToTalk() === true
  return grokPttConfigured(voice)
}

export function storeTalking(voice: VoiceStore): boolean {
  const store = voice as GrokStore
  return typeof store.talking === "function" ? store.talking() === true : false
}

export function storePttPress(voice: VoiceStore): void {
  const press = (voice as GrokStore).pttPress
  if (typeof press === "function") press()
}

export function storePttRelease(voice: VoiceStore): void {
  const release = (voice as GrokStore).pttRelease
  if (typeof release === "function") release()
}

export type PttState =
  | "idle"
  | "holding"
  | "thinking"
  | "speaking"
  | "connecting"
  | "reconnecting"
  | "parked"
  | "muted"
  | "error"

/** The visual state of the hold-to-talk button. */
export function pttState(input: {
  phase: string
  activity: string
  holding: boolean
  failure: boolean
  parked?: boolean
  muted?: boolean
}): PttState {
  if (input.phase === "failed" || input.failure) return "error"
  if (input.holding) return "holding"
  if (input.phase === "connecting") return "connecting"
  if (input.phase === "reconnecting") return "reconnecting"
  if (input.muted) return "muted"
  if (input.parked) return "parked"
  if (input.activity === "speaking") return "speaking"
  if (input.activity === "thinking") return "thinking"
  return "idle"
}

export function pttLabel(state: PttState, keyLabel: string): string {
  switch (state) {
    case "holding":
      return "Talking…"
    case "thinking":
      return "Thinking…"
    case "speaking":
      return "Speaking…"
    case "connecting":
      return "Connecting…"
    case "reconnecting":
      return "Reconnecting…"
    case "parked":
      return `Paused to save cost · hold ${keyLabel} to talk`
    case "muted":
      return "Muted · unmute to talk"
    case "error":
      return "Voice error"
    default:
      return `Hold ${keyLabel} to talk`
  }
}

/** A short, readable name for a KeyboardEvent.code. */
export function keyLabel(code: string): string {
  if (code === "Space") return "Space"
  if (code.startsWith("Key")) return code.slice(3)
  if (code.startsWith("Digit")) return code.slice(5)
  if (code === "ControlRight") return "Right Ctrl"
  if (code === "AltRight") return "Right Alt"
  if (code === "ShiftRight") return "Right Shift"
  if (code === "Backquote") return "`"
  return code
}

/** Keys that must not become the push-to-talk key. */
const RESERVED_KEYS = new Set(["Escape", "Enter", "NumpadEnter", "Tab", "Backspace"])

export function isUsablePttKey(code: string): boolean {
  return !!code && !RESERVED_KEYS.has(code)
}

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  const element = target as HTMLElement
  const tag = element.tagName
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true
  if (element.isContentEditable) return true
  return element.closest("[contenteditable=''], [contenteditable='true'], [role='textbox']") !== null
}

/**
 * Hold bookkeeping shared by every push-to-talk control on screen (the panel
 * button and the Space key). The store hears one press for the first hold and one release
 * when the last hold ends, so two controls never double-send.
 */
type HoldSource = "pointer" | "keyboard"
const holds = new Set<string>()
const [heldCount, setHeldCount] = createSignal(0)
let activeVoice: VoiceStore | undefined

export function uiHolding(): boolean {
  return heldCount() > 0
}

const ownerIds = new WeakMap<object, number>()
let nextId = 1

function holdId(source: HoldSource, owner: object): string {
  let id = ownerIds.get(owner)
  if (id === undefined) {
    id = nextId++
    ownerIds.set(owner, id)
  }
  return `${source}:${id}`
}

export function beginHold(voice: VoiceStore, source: HoldSource, owner: object): void {
  const id = holdId(source, owner)
  if (holds.has(id)) return
  const wasHeld = holds.size > 0
  holds.add(id)
  setHeldCount(holds.size)
  if (!wasHeld) {
    activeVoice = voice
    storePttPress(voice)
  }
}

export function endHold(source: HoldSource, owner: object): void {
  const id = holdId(source, owner)
  if (!holds.has(id)) return
  holds.delete(id)
  setHeldCount(holds.size)
  if (holds.size === 0 && activeVoice) {
    const voice = activeVoice
    activeVoice = undefined
    storePttRelease(voice)
  }
}

/** Releases every hold (window blur, the control unmounting, the call ending). */
export function endAllHolds(): void {
  if (holds.size === 0) return
  holds.clear()
  setHeldCount(0)
  if (activeVoice) {
    const voice = activeVoice
    activeVoice = undefined
    storePttRelease(voice)
  }
}

let keyboardUsers = 0
let keyboardOwner = {}
let removeKeyboard: (() => void) | undefined

/**
 * Installs the keyboard hold key while any push-to-talk control is mounted.
 * The key only acts while a Grok push-to-talk call is live. Ignores
 * auto-repeat, typing in text fields, and Ctrl/Alt/Meta combinations.
 * Releases on keyup, window blur, hidden window and the last unmount.
 * Listeners are reference counted, so the panel button and the window-wide key slot share one set.
 */
export function usePttKeyboard(voice: VoiceStore): void {
  onMount(() => {
    keyboardUsers += 1
    if (!removeKeyboard) installKeyboard(voice)
    onCleanup(() => {
      keyboardUsers -= 1
      if (keyboardUsers <= 0) {
        keyboardUsers = 0
        removeKeyboard?.()
        removeKeyboard = undefined
        endHold("keyboard", keyboardOwner)
      }
    })
  })
}

function installKeyboard(voice: VoiceStore): void {
  const owner = keyboardOwner

  const down = (event: KeyboardEvent) => {
    if (!pushToTalkActive(voice)) return
    if (voice.muted()) return
    if (event.repeat || event.isComposing) return
    if (event.ctrlKey || event.metaKey || event.altKey) return
    if (event.code !== pttKey(voice.settings())) return
    if (isEditable(event.target) || isEditable(document.activeElement)) return
    // Taken for push-to-talk: Space would otherwise scroll the page, type into
    // the composer or press the focused button.
    event.preventDefault()
    event.stopPropagation()
    beginHold(voice, "keyboard", owner)
  }
  const up = (event: KeyboardEvent) => {
    if (event.code !== pttKey(voice.settings())) return
    const wasHeld = holds.has(holdId("keyboard", owner))
    endHold("keyboard", owner)
    // Only swallow the keyup of a press we took, so a focused button does not
    // also "click" on Space release. Untouched presses keep their default.
    if (wasHeld) {
      event.preventDefault()
      event.stopPropagation()
    }
  }
  const blur = () => endAllHolds()
  const visibility = () => {
    if (document.visibilityState === "hidden") endAllHolds()
  }

  window.addEventListener("keydown", down, true)
  window.addEventListener("keyup", up, true)
  window.addEventListener("blur", blur)
  document.addEventListener("visibilitychange", visibility)
  removeKeyboard = () => {
    window.removeEventListener("keydown", down, true)
    window.removeEventListener("keyup", up, true)
    window.removeEventListener("blur", blur)
    document.removeEventListener("visibilitychange", visibility)
  }
}

/** A failure that came from Grok, such as a missing xAI key (kind "grok_auth" / "grok_connect"). */
export function isGrokFailure(failure: { kind: string; message: string } | undefined): boolean {
  if (!failure) return false
  return /^grok/i.test(failure.kind) || /xai|grok/i.test(failure.message)
}

/** Proposed store flag: the Grok socket is parked after an idle hang-up. */
export function storeIdleParked(voice: VoiceStore): boolean {
  const parked = (voice as GrokStore).idleParked
  return typeof parked === "function" ? parked() === true : false
}

export function storeBilledEstimated(voice: VoiceStore): boolean {
  const estimated = (voice as GrokStore).billedEstimated
  return typeof estimated === "function" ? estimated() !== false : true
}

/** Store value: billed audio seconds reported by xAI for this call. */
export function storeBilledSeconds(voice: VoiceStore): number | undefined {
  const billed = (voice as GrokStore).billedSeconds
  if (typeof billed !== "function") return undefined
  const value = billed()
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

// ---------------------------------------------------------------------------
// Failures: a specific cause and a fix hint for the failure panel.
// ---------------------------------------------------------------------------

export type FailureCause =
  | "grok_key_missing"
  | "grok_key_rejected"
  | "grok_unreachable"
  | "grok_quota"
  | "grok_busy"
  | "microphone"
  | "session"
  | "other"

export interface FailureAdvice {
  cause: FailureCause
  /** Short headline, e.g. "No xAI key found". */
  title: string
  /** One or two sentences telling the developer how to fix it. */
  hint: string
  /** The engine's own message, kept for detail when it adds something. */
  detail?: string
}

const KEY_SETUP_HINT =
  "Set the Windows user environment variable XAI_API_KEY (Start → \"Edit environment variables for your account\" → New), or run `opencode auth login` and pick xAI. Then fully quit and reopen OpenCode Desktop."

export function failureAdvice(
  failure: { kind: string; message: string } | undefined,
  engine: VoiceEngine,
): FailureAdvice | undefined {
  if (!failure) return undefined
  const kind = failure.kind.toLowerCase()
  const text = failure.message.toLowerCase()
  const grok = engine === "grok" || /^grok/.test(kind) || /xai|grok/.test(text)

  // Microphone and session problems read the same on every engine; keep their wording.
  if (!grok && (kind === "microphone" || kind === "session" || kind === "microphone-silent")) return undefined
  if (/microphone|getusermedia|notallowed/.test(`${kind} ${text}`)) {
    return { cause: "microphone", title: "Microphone unavailable", hint: failure.message }
  }
  if (kind === "session") {
    return { cause: "session", title: "No session open", hint: failure.message }
  }
  if (grok) {
    if (/no xai (api )?key|key (is )?not (set|found)|missing .*key|xai_api_key/.test(text) || kind === "grok_key_missing") {
      return { cause: "grok_key_missing", title: "No xAI key found", hint: KEY_SETUP_HINT, detail: failure.message }
    }
    if (kind === "grok_busy") {
      return {
        cause: "grok_busy",
        title: "xAI's limit on live voice sessions is reached",
        hint: "xAI allows 10 live voice sessions at once for this team. End another Grok call (on this or another computer), then try again.",
        detail: failure.message,
      }
    }
    if (kind === "grok_quota" || /quota|credit|billing|rate limit|exhausted/.test(text)) {
      return {
        cause: "grok_quota",
        title: "xAI says this key is out of quota or credit",
        hint: "Check usage and billing in the xAI console (console.x.ai), or use Gemini or Phonic for now.",
        detail: failure.message,
      }
    }
    if (kind === "grok_auth" || /reject|refus|401|403|unauthori[sz]ed|invalid (api )?key/.test(text)) {
      return {
        cause: "grok_key_rejected",
        title: "xAI rejected the key",
        hint: "The xAI key on this computer was refused. Create a new key at console.x.ai, replace XAI_API_KEY, then fully quit and reopen OpenCode Desktop.",
        detail: failure.message,
      }
    }
    if (kind === "grok_connect" || kind === "connection_closed" || /reach|network|closed|timeout|timed out|socket/.test(text)) {
      return {
        cause: "grok_unreachable",
        title: "Couldn't reach xAI",
        hint: "Check your internet connection, then try again. If it keeps failing, use Gemini or Phonic for now.",
        detail: failure.message,
      }
    }
  }
  if (grok && /could not start/.test(text)) {
    // The generic start failure: the cause was lost on the way to the panel.
    return {
      cause: "grok_unreachable",
      title: "The Grok call could not start",
      hint: "The exact cause was not reported. Check that an xAI key is set (Settings → Phonic Voice → Grok Voice → xAI key) and that you are online, then try again.",
      detail: failure.message,
    }
  }
  return { cause: "other", title: failure.message, hint: "" }
}

// ---------------------------------------------------------------------------
// Readiness: which engines have a key. Uses the proposed `engineReadiness` RPC
// when the server has it; otherwise the existing `grokReady` and
// `geminiFallbackReady` RPCs (Gemini stays unknown without the new RPC).
// ---------------------------------------------------------------------------

const [readiness, setReadiness] = createSignal<EngineReadiness>({})
let readinessAt = 0
let readinessTask: Promise<void> | undefined

export function engineReadiness(): EngineReadiness {
  return readiness()
}

export function refreshReadiness(client: unknown, maxAgeMs = 30_000): Promise<void> {
  if (readinessTask) return readinessTask
  if (Date.now() - readinessAt < maxAgeMs) return Promise.resolve()
  const rpc = (client as { rpc(contract: unknown): unknown }).rpc(Phonic) as {
    grokReady?: (input: Record<string, never>) => Promise<{ key: boolean }>
    geminiFallbackReady?: (input: Record<string, never>) => Promise<{ phonicKey: boolean }>
    engineReadiness?: (input: Record<string, never>) => Promise<EngineReadiness>
  }
  readinessTask = (async () => {
    const next: EngineReadiness = {}
    if (typeof rpc.engineReadiness === "function") {
      try {
        const all = await rpc.engineReadiness({})
        if (typeof all.grok === "boolean") next.grok = all.grok
        if (typeof all.gemini === "boolean") next.gemini = all.gemini
        if (typeof all.phonic === "boolean") next.phonic = all.phonic
      } catch {
        // Fall through to the single-engine checks.
      }
    }
    if (next.grok === undefined && typeof rpc.grokReady === "function") {
      try {
        next.grok = (await rpc.grokReady({})).key === true
      } catch {
        // Unknown stays unknown.
      }
    }
    if (next.phonic === undefined && typeof rpc.geminiFallbackReady === "function") {
      try {
        next.phonic = (await rpc.geminiFallbackReady({})).phonicKey === true
      } catch {
        // Unknown stays unknown.
      }
    }
    readinessAt = Date.now()
    setReadiness(next)
  })().finally(() => {
    readinessTask = undefined
  })
  return readinessTask
}

export function engineName(engine: VoiceEngine): string {
  return engine === "gemini" ? "Gemini 4 Live" : engine === "grok" ? "Grok Voice" : "Phonic 1.1"
}
