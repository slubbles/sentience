import { createEffect, createSignal, Index, onMount, Show } from "solid-js"
import { usePlugin, type MountedSession } from "@opencode/plugin/gui"
import { costPerMinute, formatClock, type VoiceStore } from "./state"
import { PushToTalkButton } from "./ptt-button"
import { GROK_COST_PER_MINUTE } from "./grok-tuning"
import {
  callEngine,
  engineName,
  engineReadiness,
  failureAdvice,
  grokTurnMode,
  isGrokFailure,
  keyLabel,
  pttKey,
  refreshReadiness,
  savedEngine,
  storeBilledEstimated,
  storeBilledSeconds,
  storeIdleParked,
  withGrokSettings,
  type VoiceEngine,
} from "./grok-ptt"
import { geminiPushToTalk } from "./gemini-tuning"

export interface VoicePanelProps {
  readonly voice: VoiceStore
  readonly session: MountedSession
}

function statusText(phase: string, activity: string): string {
  switch (phase) {
    case "connecting":
      return "Connecting"
    case "live":
      switch (activity) {
        case "user":
          return "Hearing you"
        case "thinking":
          return "Thinking"
        case "speaking":
          return "Speaking"
        default:
          return "Listening"
      }
    case "reconnecting":
      return "Reconnecting"
    case "ending":
      return "Ending"
    case "failed":
      return "Call ended"
    default:
      return "Ready"
  }
}

function dotColor(phase: string): string {
  if (phase === "live") return "var(--color-success, #3ba55d)"
  if (phase === "reconnecting") return "var(--color-warning, #d9a441)"
  if (phase === "failed") return "var(--color-error, #d9534f)"
  return "var(--color-muted, #888)"
}

export function VoicePanel(props: VoicePanelProps) {
  const ctx = usePlugin()
  const ui = ctx.ui
  const voice = props.voice

  const level = () => Math.max(0, Math.min(1, voice.micLevel()))
  const running = () => voice.active()
  const status = () => {
    if (storeIdleParked(voice) && voice.phase() === "live") return "Paused (idle)"
    return statusText(voice.phase(), voice.activity())
  }
  const grokPtt = () => callEngine(voice) === "grok" && grokTurnMode(voice.settings()) === "ptt"
  /** Gemini push-to-talk (turn-taking "ptt"): the same button and hint as Grok. */
  const geminiPtt = () => callEngine(voice) === "gemini" && geminiPushToTalk(voice.settings()?.geminiTurnTaking)
  const advice = () => failureAdvice(voice.failure(), callEngine(voice))
  const [switchingTo, setSwitchingTo] = createSignal<VoiceEngine | undefined>(undefined)

  onMount(() => {
    void refreshReadiness(ctx.client)
  })

  // After a failed call, check again which engines have a key (the developer
  // may have just added one).
  createEffect(() => {
    if (voice.phase() === "failed") void refreshReadiness(ctx.client, 5_000)
  })

  /** Saves `engine` as the engine for calls, then starts a new call on it. */
  async function switchEngine(engine: VoiceEngine) {
    const current = voice.settings()
    if (!current || switchingTo()) return
    setSwitchingTo(engine)
    try {
      await voice.saveSettings(withGrokSettings(current, { engine }))
      await voice.start(props.session.id)
    } catch {
      // The start path reports its own failure in the panel.
    } finally {
      setSwitchingTo(undefined)
    }
  }

  const alternatives = (): VoiceEngine[] => {
    const ready = engineReadiness()
    const failed = callEngine(voice)
    // Gemini has no readiness RPC today, so it is offered unless the server says it has no key.
    return (["gemini", "phonic"] as VoiceEngine[]).filter(
      (engine) => engine !== failed && (engine === "gemini" ? ready.gemini !== false : ready.phonic === true),
    )
  }
  const [draft, setDraft] = createSignal("")
  let log: HTMLDivElement | undefined
  let stick = true

  // Follow the newest words as they stream in, unless the reader scrolled back.
  createEffect(() => {
    const lines = voice.captions()
    if (!log || lines.length === 0) return
    const last = lines[lines.length - 1]
    // Track the streaming text as well as the number of lines.
    void last.text
    if (stick) log.scrollTop = log.scrollHeight
  })

  function submit() {
    const text = draft().trim()
    if (!text) return
    setDraft("")
    if (/^(stop|goodbye|bye|hang up|end call)$/i.test(text)) {
      voice.stop(`typed "${text}" in the call box`)
      return
    }
    voice.send(text)
  }

  function start() {
    void voice.start(props.session.id)
  }

  return (
    <div
      style={{
        display: "flex",
        "flex-direction": "column",
        height: "100%",
        "box-sizing": "border-box",
        padding: "12px",
        gap: "12px",
      }}
    >
      <div
        style={{
          display: "flex",
          "align-items": "center",
          "justify-content": "space-between",
          gap: "8px",
        }}
      >
        <div style={{ display: "flex", "align-items": "center", gap: "8px", "min-width": 0 }}>
          <span
            aria-hidden="true"
            style={{
              width: "8px",
              height: "8px",
              "border-radius": "50%",
              background: dotColor(voice.phase()),
              "flex-shrink": 0,
            }}
          />
          <span style={{ "font-size": "13px", "font-weight": 500 }}>{status()}</span>
          <Show when={voice.sharingScreen()}>
            <span
              style={{
                "font-size": "11px",
                padding: "1px 6px",
                "border-radius": "8px",
                background: "var(--color-error, #d9534f)",
                color: "#fff",
              }}
            >
              Sharing screen
            </span>
          </Show>
          <Show when={voice.muted() && running()}>
            <span style={{ "font-size": "12px", opacity: 0.7 }}>Muted</span>
          </Show>
        </div>
        <span style={{ "font-size": "12px", "font-variant-numeric": "tabular-nums", opacity: 0.7 }}>
          {formatClock(voice.elapsed())}
        </span>
      </div>

      <Show
        when={running()}
        fallback={
          <div style={{ display: "flex", "flex-direction": "column", gap: "10px" }}>
            <Show
              when={voice.failure()}
              fallback={
                <p style={{ margin: 0, "font-size": "13px", opacity: 0.8 }}>
                  {savedEngine(voice.settings()) === "grok"
                    ? grokTurnMode(voice.settings()) === "ptt"
                      ? `Talk to this session with Grok. Press Call, then hold ${keyLabel(pttKey(voice.settings()))} or the Hold to talk button while you speak. Let go to send.`
                      : "Talk to this session with your voice. Your microphone audio goes to Grok."
                    : savedEngine(voice.settings()) === "gemini"
                      ? geminiPushToTalk(voice.settings()?.geminiTurnTaking)
                        ? `Talk to this session with Gemini. Press Call, then hold ${keyLabel(pttKey(voice.settings()))} or the Hold to talk button while you speak. Let go to send.`
                        : "Talk to this session with your voice. Your microphone audio goes to Gemini."
                      : "Talk to this session with your voice. Your microphone audio goes to Phonic."}
                </p>
              }
            >
              {(failure) => (
                <div
                  role={isGrokFailure(failure()) || callEngine(voice) === "grok" ? "alert" : undefined}
                  style={{
                    display: "flex",
                    "flex-direction": "column",
                    gap: "6px",
                    padding: isGrokFailure(failure()) ? "8px 10px" : 0,
                    "border-radius": "8px",
                    border: isGrokFailure(failure()) ? "1px solid var(--color-error, #d9534f)" : "none",
                  }}
                >
                  <Show
                    when={advice() && advice()!.cause !== "other"}
                    fallback={<p style={{ margin: 0, "font-size": "13px" }}>{failure().message}</p>}
                  >
                    <p
                      style={{
                        margin: 0,
                        "font-size": "13px",
                        "font-weight": 600,
                        color: "var(--color-error, #d9534f)",
                      }}
                    >
                      {advice()!.title}
                    </p>
                    <p style={{ margin: 0, "font-size": "12px", "line-height": 1.4 }}>{advice()!.hint}</p>
                    <Show when={advice()!.detail && advice()!.detail !== advice()!.title}>
                      <p style={{ margin: 0, "font-size": "11px", opacity: 0.65, "overflow-wrap": "anywhere" }}>
                        {advice()!.detail}
                      </p>
                    </Show>
                  </Show>
                </div>
              )}
            </Show>
            <div>
              <Show
                when={voice.failure()}
                fallback={
                  <ui.Button variant="contrast" onClick={start}>
                    Start voice call
                  </ui.Button>
                }
              >
                <div style={{ display: "flex", gap: "6px", "flex-wrap": "wrap" }}>
                  <ui.Button variant="contrast" onClick={() => void voice.retry()}>
                    Try again
                  </ui.Button>
                  <Show when={isGrokFailure(voice.failure()) || callEngine(voice) === "grok"}>
                    {alternatives().map((engine) => (
                      <ui.Button
                        variant="neutral"
                        busy={switchingTo() === engine}
                        disabled={switchingTo() !== undefined}
                        onClick={() => void switchEngine(engine)}
                      >
                        {`Switch to ${engine === "gemini" ? "Gemini" : "Phonic"}`}
                      </ui.Button>
                    ))}
                  </Show>
                </div>
              </Show>
            </div>
          </div>
        }
      >
        <div>
          <div
            style={{
              display: "flex",
              "justify-content": "space-between",
              "font-size": "11px",
              opacity: 0.7,
              "margin-bottom": "4px",
            }}
          >
            <span>Microphone</span>
            <span>{Math.round(level() * 100)}%</span>
          </div>
          <div
            role="meter"
            aria-label="Microphone level"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(level() * 100)}
            style={{
              height: "4px",
              "border-radius": "2px",
              background: "var(--border, rgba(127, 127, 127, 0.25))",
              overflow: "hidden",
            }}
          >
            <div
              style={{
                width: `${Math.round(level() * 100)}%`,
                height: "100%",
                background: "currentColor",
                transition: "width 80ms linear",
              }}
            />
          </div>
        </div>

        <div
          ref={(element) => (log = element)}
          onScroll={(event) => {
            const element = event.currentTarget
            stick = element.scrollHeight - element.scrollTop - element.clientHeight < 48
          }}
          aria-live="polite"
          style={{
            flex: 1,
            "min-height": "80px",
            "overflow-y": "auto",
            display: "flex",
            "flex-direction": "column",
            gap: "8px",
          }}
        >
          <Show
            when={voice.captions().length > 0}
            fallback={<p style={{ margin: 0, "font-size": "13px", opacity: 0.6 }}>Captions appear here.</p>}
          >
            <Index each={voice.captions()}>
              {(line) => (
                <div
                  style={{
                    display: "flex",
                    "justify-content": line().role === "user" ? "flex-end" : "flex-start",
                  }}
                >
                  <div
                    style={{
                      "max-width": "85%",
                      padding: "6px 10px",
                      "border-radius": "10px",
                      background:
                        line().role === "user" ? "var(--surface-2, rgba(127, 127, 127, 0.16))" : "transparent",
                      border:
                        line().role === "assistant"
                          ? "1px solid var(--border, rgba(127, 127, 127, 0.25))"
                          : "none",
                      opacity: line().final ? 1 : 0.65,
                      "white-space": "pre-wrap",
                      "overflow-wrap": "anywhere",
                      "font-size": "13px",
                      "line-height": 1.4,
                    }}
                  >
                    {line().text}
                  </div>
                </div>
              )}
            </Index>
          </Show>
        </div>

        <p style={{ margin: 0, "font-size": "12px", opacity: 0.7 }}>
          <Show
            when={callEngine(voice) === "grok" && storeBilledSeconds(voice) !== undefined}
            fallback={<>About ${voice.cost().toFixed(2)} so far.</>}
          >
            About ${voice.cost().toFixed(3)} so far (
            {Math.round(storeBilledSeconds(voice) ?? 0)} s of {storeBilledEstimated(voice) ? "audio, estimated: xAI has not reported billed seconds" : "billed audio"}).
          </Show>
        </p>

        <div style={{ display: "flex", gap: "6px" }}>
          <input
            value={draft()}
            placeholder="Type to the voice, or say stop"
            onInput={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault()
                submit()
              }
            }}
            style={{
              flex: 1,
              "min-width": 0,
              background: "transparent",
              border: "1px solid var(--border, rgba(127, 127, 127, 0.25))",
              "border-radius": "6px",
              padding: "5px 8px",
              color: "inherit",
              "font-size": "13px",
              "font-family": "inherit",
            }}
          />
          <ui.Button size="small" onClick={submit}>
            Send
          </ui.Button>
        </div>

        <PushToTalkButton voice={voice} />
        <Show when={(grokPtt() || geminiPtt()) && voice.live() && !voice.muted()}>
          <p style={{ margin: 0, "font-size": "12px", opacity: 0.7 }}>
            {storeIdleParked(voice)
              ? `${geminiPtt() ? "Gemini" : "Grok"} hung up the line while idle to save cost. Hold ${keyLabel(pttKey(voice.settings()))} or the button to reconnect and talk.`
              : `Hold ${keyLabel(pttKey(voice.settings()))} or the button while you speak; let go to send. The Call pill starts and mutes the call; this button is how you talk.`}
          </p>
        </Show>

        <div style={{ display: "flex", gap: "8px" }}>
          <ui.Button size="small" onClick={() => voice.toggleMute()}>
            {voice.muted() ? "Unmute" : "Mute"}
          </ui.Button>
          <ui.Button size="small" variant="danger" onClick={() => voice.stop("pressed Hang up")}>
            End
          </ui.Button>
        </div>
      </Show>
    </div>
  )
}
