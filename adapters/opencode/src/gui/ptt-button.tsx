import { createEffect, createMemo, onCleanup, Show } from "solid-js"
import type { VoiceStore } from "./state"
import {
  beginHold,
  callEngine,
  endAllHolds,
  endHold,
  keyLabel,
  pttKey,
  pttLabel,
  pttState,
  pushToTalkActive,
  pushToTalkShown,
  storeIdleParked,
  storeTalking,
  uiHolding,
  usePttKeyboard,
  type PttState,
} from "./grok-ptt"

/**
 * Waveform animation per state (add-voice convention): listening/holding slow,
 * speaking fast, connecting and thinking slower and slightly dimmed. Static
 * when prefers-reduced-motion is set.
 */
const WAVE_CSS = `
.grok-ptt-wave { display: inline-flex; align-items: center; gap: 2px; height: 16px; flex-shrink: 0; }
.grok-ptt-wave i { display: block; width: 3px; height: 16px; border-radius: 2px; background: currentColor; transform: scaleY(0.45); transform-origin: center; }
.grok-ptt-wave[data-state="holding"] i { animation: grok-ptt-bar 1.1s ease-in-out infinite; }
.grok-ptt-wave[data-state="speaking"] i { animation: grok-ptt-bar 0.45s ease-in-out infinite; }
.grok-ptt-wave[data-state="thinking"] i, .grok-ptt-wave[data-state="connecting"] i, .grok-ptt-wave[data-state="reconnecting"] i { animation: grok-ptt-bar 1.8s ease-in-out infinite; opacity: 0.75; }
.grok-ptt-button:focus-visible { outline: 2px solid var(--color-accent, #4c8bf5); outline-offset: 2px; }
.grok-ptt-button[aria-disabled="true"] { cursor: default; }
@container grok-ptt (max-width: 220px) { .grok-ptt-label { font-size: 12px; } }
.grok-ptt-wave i:nth-child(2) { animation-delay: -0.2s; }
.grok-ptt-wave i:nth-child(3) { animation-delay: -0.4s; }
.grok-ptt-wave i:nth-child(4) { animation-delay: -0.6s; }
@keyframes grok-ptt-bar { 0%, 100% { transform: scaleY(0.4); } 50% { transform: scaleY(1); } }
@media (prefers-reduced-motion: reduce) {
  .grok-ptt-wave i { animation: none !important; transform: scaleY(0.6); }
}
`

function Waveform(props: { state: PttState }) {
  return (
    <span class="grok-ptt-wave" data-state={props.state} aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
    </span>
  )
}

function buttonColors(state: PttState): { background: string; border: string; color: string } {
  switch (state) {
    case "holding":
      return {
        background: "var(--color-success, #3ba55d)",
        border: "var(--color-success, #3ba55d)",
        color: "#fff",
      }
    case "error":
      return {
        background: "transparent",
        border: "var(--color-error, #d9534f)",
        color: "var(--color-error, #d9534f)",
      }
    case "connecting":
    case "reconnecting":
    case "muted":
      return {
        background: "transparent",
        border: "var(--border, rgba(127, 127, 127, 0.35))",
        color: "inherit",
      }
    case "parked":
      return {
        background: "var(--surface-2, rgba(127, 127, 127, 0.08))",
        border: "var(--border, rgba(127, 127, 127, 0.35))",
        color: "inherit",
      }
    default:
      return {
        background: "var(--surface-2, rgba(127, 127, 127, 0.12))",
        border: "var(--border, rgba(127, 127, 127, 0.35))",
        color: "inherit",
      }
  }
}

export interface PushToTalkButtonProps {
  readonly voice: VoiceStore
}

/**
 * The push-to-talk key (Space by default) for the whole window, with no UI. It
 * stays mounted for the life of the window, so the key works whether or not the
 * side panel is open (the floating call card that used to carry it is gone).
 */
export function PushToTalkKeys(props: { readonly voice: VoiceStore }) {
  usePttKeyboard(props.voice)
  return null
}

/**
 * Hold-to-talk for Grok push-to-talk calls. Renders nothing unless the call is
 * a Grok call in push-to-talk mode. Pointer down starts the turn; pointer up,
 * cancel or leaving the button ends it. No pointer capture, so leaving the
 * button while held is seen and releases. Pressing while Grok speaks is a
 * barge-in, which the engine handles inside pttPress().
 */
export function PushToTalkButton(props: PushToTalkButtonProps) {
  const voice = props.voice
  const owner = {}
  usePttKeyboard(voice)

  const shown = () => pushToTalkShown(voice)
  const holding = () => uiHolding() || storeTalking(voice)
  const state = createMemo<PttState>(() =>
    pttState({
      phase: voice.phase(),
      activity: voice.activity(),
      holding: holding(),
      failure: voice.failure() !== undefined && voice.phase() === "failed",
      parked: storeIdleParked(voice),
      muted: voice.muted(),
    }),
  )
  const key = () => keyLabel(pttKey(voice.settings()))
  const label = () => pttLabel(state(), key())
  /** Who the caller is talking to: the same button serves Gemini push-to-talk. */
  const who = () => (callEngine(voice) === "gemini" ? "Gemini" : "Grok")
  const announce = () => {
    const current = state()
    if (current === "idle") return `${who()} push-to-talk ready. Hold the button or ${key()} to talk.`
    return label()
  }
  // Reconnecting (network) and parked (idle hang-up) still accept a press: the
  // engine queues the held frames and redials. Only the first dial, an error
  // and mute block it.
  const disabled = () =>
    !pushToTalkActive(voice) || state() === "connecting" || state() === "error" || voice.muted()

  // Call ended, fell back to another engine, or muted while holding: let go.
  createEffect(() => {
    if ((voice.muted() || !voice.active()) && uiHolding()) endAllHolds()
  })

  // If the call stops being a push-to-talk call mid-hold, let go.
  createEffect(() => {
    if (!shown() && uiHolding()) endAllHolds()
  })
  onCleanup(() => endHold("pointer", owner))

  const press = (event: PointerEvent) => {
    if (disabled()) return
    if (event.pointerType === "mouse" && event.button !== 0) return
    event.preventDefault()
    beginHold(voice, "pointer", owner)
  }
  const release = () => endHold("pointer", owner)

  return (
    <Show when={shown()}>
      <style>{WAVE_CSS}</style>
      <div style={{ "container-type": "inline-size", "container-name": "grok-ptt", width: "100%" }}>
      <button
        type="button"
        class="grok-ptt-button"
        aria-pressed={holding()}
        aria-disabled={disabled()}
        aria-label={`${label()}. Hold to talk to ${who()}.`}
        title={
          state() === "speaking"
            ? `Hold to interrupt ${who()} and talk (${key()})`
            : `Hold to talk to ${who()} (${key()})`
        }
        onPointerDown={press}
        onPointerUp={release}
        onPointerCancel={release}
        onPointerLeave={release}
        onContextMenu={(event) => event.preventDefault()}
        style={{
          display: "flex",
          "align-items": "center",
          "justify-content": "center",
          gap: "8px",
          width: "100%",
          "min-height": "40px",
          padding: "4px 12px",
          "border-radius": "8px",
          border: `1px solid ${buttonColors(state()).border}`,
          background: buttonColors(state()).background,
          color: buttonColors(state()).color,
          "font-family": "inherit",
          "font-size": "13px",
          "font-weight": 500,
          cursor: disabled() ? "default" : "pointer",
          opacity: state() === "connecting" ? 0.75 : 1,
          "touch-action": "none",
          "user-select": "none",
          "-webkit-user-select": "none",
        }}
      >
        <Waveform state={state()} />
        <span class="grok-ptt-label" style={{ "overflow-wrap": "anywhere" }}>{label()}</span>
      </button>
      </div>
      <span role="status" aria-live="polite" style={SR_ONLY}>
        {announce()}
      </span>
    </Show>
  )
}

const SR_ONLY = {
  position: "absolute",
  width: "1px",
  height: "1px",
  padding: "0",
  margin: "-1px",
  overflow: "hidden",
  clip: "rect(0, 0, 0, 0)",
  "white-space": "nowrap",
  border: "0",
} as const
