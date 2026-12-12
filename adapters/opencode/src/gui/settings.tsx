import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { usePlugin } from "@opencode/plugin/gui"
import type { VoiceSettings } from "../rpc"
import { formatClock, type VoiceStore } from "./state"
import {
  clearCalls,
  getInputDeviceId,
  loadCalls,
  setInputDeviceId,
  type JournalCall,
} from "./journal"
import { clearMemory, loadMemory, type MemoryEntry } from "./memory"
import {
  DEFAULT_GROK_VOICE,
  DEFAULT_PTT_KEY,
  grokTurnMode as savedGrokTurnMode,
  grokVoice as savedGrokVoice,
  isUsablePttKey,
  keyLabel,
  pttKey as savedPttKey,
  DEFAULT_GROK_IDLE_MINUTES,
  engineReadiness,
  grokIdleMinutes as savedGrokIdleMinutes,
  normalizeIdleChoice,
  refreshReadiness,
  savedEngine,
  withGrokSettings,
  type GrokTurnMode,
  type VoiceEngine,
} from "./grok-ptt"

export interface VoiceSettingsPageProps {
  readonly voice: VoiceStore
}

type InputDevice = {
  deviceId: string
  label: string
}

const speedOptions = [
  { value: "0.8", label: "0.8x" },
  { value: "0.9", label: "0.9x" },
  { value: "1", label: "1.0x" },
  { value: "1.1", label: "1.1x" },
  { value: "1.2", label: "1.2x" },
  { value: "1.5", label: "1.5x" },
]

const engineOptions: { value: VoiceEngine; label: string }[] = [
  { value: "phonic", label: "Phonic 1.1" },
  { value: "gemini", label: "Gemini 4 Live" },
  { value: "grok", label: "Grok Voice" },
]

const grokVoiceOptions = [
  { value: "eve", label: "Eve (default)" },
  { value: "ara", label: "Ara" },
  { value: "rex", label: "Rex" },
  { value: "sal", label: "Sal" },
  { value: "leo", label: "Leo" },
]

const grokTurnModeOptions: { value: GrokTurnMode; label: string }[] = [
  { value: "ptt", label: "Push-to-talk (hold to talk)" },
  { value: "vad", label: "Automatic (server VAD)" },
]

const geminiVoiceOptions = [
  { value: "Puck", label: "Puck" },
  { value: "Charon", label: "Charon" },
  { value: "Kore", label: "Kore" },
  { value: "Fenrir", label: "Fenrir" },
  { value: "Aoede", label: "Aoede" },
  { value: "Leda", label: "Leda" },
  { value: "Orus", label: "Orus" },
  { value: "Zephyr", label: "Zephyr" },
  { value: "Achernar", label: "Achernar (soft female)" },
]

const turnTakingOptions = [
  { value: "ptt", label: "Push to talk (default; hold Space or the button to speak)" },
  { value: "patient", label: "Hands-free, patient (Gemini decides when your turn ends; waits through pauses)" },
  { value: "snappy", label: "Hands-free, snappy (Gemini decides when your turn ends; answers sooner)" },
]

/** The Gemini turn-taking choice shown in Settings: push-to-talk unless hands-free was saved. */
function geminiTurnChoice(value: string | undefined): "ptt" | "patient" | "snappy" {
  return value === "patient" || value === "snappy" ? value : "ptt"
}

/** The saved Gemini idle hang-up in minutes (0 = never), default 3. Same choices as Grok. */
function savedGeminiIdleMinutes(settings: VoiceSettings | undefined): number {
  const value = (settings as { geminiIdleMinutes?: unknown } | undefined)?.geminiIdleMinutes
  return typeof value === "number" ? normalizeIdleChoice(String(value)) : DEFAULT_GROK_IDLE_MINUTES
}

const thinkingOptions = [
  { value: "minimal", label: "Minimal (fastest)" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High (slowest)" },
]

const minuteOptions = [
  { value: "5", label: "5 minutes" },
  { value: "10", label: "10 minutes" },
  { value: "15", label: "15 minutes" },
  { value: "20", label: "20 minutes" },
  { value: "30", label: "30 minutes" },
  { value: "45", label: "45 minutes" },
  { value: "60", label: "60 minutes" },
  { value: "90", label: "90 minutes" },
  { value: "0", label: "No limit" },
]

const endingLabels: Record<JournalCall["ending"], string> = {
  "hung-up": "Hung up",
  failed: "Failed",
  disconnected: "Disconnected",
}

/** Accepts either `{ deviceId, label }` or a browser `MediaDeviceInfo`, since the audio module owns the shape. */
function normalizeDevices(value: unknown): InputDevice[] {
  if (!Array.isArray(value)) return []
  const devices: InputDevice[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== "object" || item === null) continue
    const entry = item as Record<string, unknown>
    if (typeof entry.kind === "string" && entry.kind !== "audioinput") continue
    const id =
      typeof entry.deviceId === "string" ? entry.deviceId : typeof entry.id === "string" ? entry.id : ""
    if (!id || seen.has(id)) continue
    const name =
      typeof entry.label === "string" ? entry.label : typeof entry.name === "string" ? entry.name : ""
    seen.add(id)
    devices.push({ deviceId: id, label: name.trim() || `Microphone ${devices.length + 1}` })
  }
  return devices
}

async function browserInputDevices(): Promise<InputDevice[]> {
  try {
    const media = typeof navigator === "undefined" ? undefined : navigator.mediaDevices
    if (!media || typeof media.enumerateDevices !== "function") return []
    const all = await media.enumerateDevices()
    return normalizeDevices(all)
  } catch {
    return []
  }
}

/** The audio module's list when it offers one, else the browser's own input devices. */
async function listInputDevices(): Promise<InputDevice[]> {
  try {
    const audio = (await import("../voice/audio")) as unknown as {
      listInputDevices?: () => Promise<unknown> | unknown
    }
    if (typeof audio.listInputDevices === "function") {
      const listed = normalizeDevices(await audio.listInputDevices())
      if (listed.length > 0) return listed
    }
  } catch {
    // Older audio modules have no device list; fall through to the browser.
  }
  return browserInputDevices()
}

function callTime(at: number): string {
  try {
    return new Date(at).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    })
  } catch {
    return new Date(at).toISOString()
  }
}

function callLength(call: JournalCall): string {
  const end = call.endedAt ?? Date.now()
  return formatClock(Math.max(0, Math.round((end - call.startedAt) / 1000)))
}

export function VoiceSettingsPage(props: VoiceSettingsPageProps) {
  const ctx = usePlugin()
  const ui = ctx.ui

  const [voiceID, setVoiceID] = createSignal("grant")
  const [engine, setEngine] = createSignal<VoiceEngine>("gemini")
  const [grokTurnMode, setGrokTurnMode] = createSignal<GrokTurnMode>("ptt")
  const [grokVoice, setGrokVoice] = createSignal(DEFAULT_GROK_VOICE)
  const [pttKey, setPttKey] = createSignal(DEFAULT_PTT_KEY)
  const [capturingKey, setCapturingKey] = createSignal(false)
  const [grokIdle, setGrokIdle] = createSignal(String(DEFAULT_GROK_IDLE_MINUTES))
  const [shareScreen, setShareScreen] = createSignal(false)
  const [thinking, setThinking] = createSignal("minimal")
  const [search, setSearch] = createSignal(false)
  const [geminiVoice, setGeminiVoice] = createSignal("Puck")
  // Push-to-talk is the Gemini default (like Grok); "patient" and "snappy" are hands-free.
  const [geminiTurnTaking, setGeminiTurnTaking] = createSignal("ptt")
  const [geminiIdle, setGeminiIdle] = createSignal(String(DEFAULT_GROK_IDLE_MINUTES))
  const [fallbackToPhonic, setFallbackToPhonic] = createSignal(false)
  const [followAlong, setFollowAlong] = createSignal(true)
  const [autoSaveCallState, setAutoSaveCallState] = createSignal(true)
  const [speed, setSpeed] = createSignal("1")
  const [language, setLanguage] = createSignal("en")
  const [maxMinutes, setMaxMinutes] = createSignal("0")
  const [base, setBase] = createSignal<VoiceSettings | undefined>(undefined)
  const [loaded, setLoaded] = createSignal(false)
  const [saving, setSaving] = createSignal(false)
  const [saved, setSaved] = createSignal(false)
  const [error, setError] = createSignal<string | undefined>(undefined)
  const [inputDevice, setInputDevice] = createSignal(getInputDeviceId())
  const [devices, setDevices] = createSignal<InputDevice[]>([])
  const [calls, setCalls] = createSignal<JournalCall[]>([])
  const [facts, setFacts] = createSignal<MemoryEntry[]>(loadMemory())

  const microphoneOptions = createMemo(() => {
    const options = [
      { value: "", label: "System default" },
      ...devices().map((device) => ({ value: device.deviceId, label: device.label })),
    ]
    const current = inputDevice()
    if (current && !devices().some((device) => device.deviceId === current)) {
      options.push({ value: current, label: "Saved microphone (not connected)" })
    }
    return options
  })

  createEffect(() => {
    const settings = props.voice.settings()
    if (!settings || loaded()) return
    setBase(settings)
    setVoiceID(settings.voice)
    setEngine(savedEngine(settings))
    setGrokTurnMode(savedGrokTurnMode(settings))
    setGrokVoice(savedGrokVoice(settings))
    setPttKey(savedPttKey(settings))
    setGrokIdle(String(savedGrokIdleMinutes(settings)))
    setShareScreen(settings.shareScreen === true)
    setThinking(settings.thinking ?? "minimal")
    setSearch(settings.search === true)
    setGeminiVoice(settings.geminiVoice ?? "Puck")
    setGeminiTurnTaking(geminiTurnChoice(settings.geminiTurnTaking))
    setGeminiIdle(String(savedGeminiIdleMinutes(settings)))
    setFallbackToPhonic(settings.fallbackToPhonic === true)
    setFollowAlong(settings.followAlong !== false)
    setAutoSaveCallState(settings.autoSaveCallState !== false)
    setSpeed(String(settings.speed))
    setLanguage(settings.language)
    setMaxMinutes(String(settings.maxMinutes))
    setLoaded(true)
  })

  async function load() {
    setError(undefined)
    try {
      await props.voice.loadSettings()
    } catch {
      setError("Could not load your voice settings. The OpenCode server may be unreachable.")
    }
  }

  onMount(() => {
    void refreshReadiness(ctx.client) // Grok settings: which engines have a key
    void load()
    setCalls(loadCalls())
    setFacts(loadMemory())
    void refreshDevices()

    const media = typeof navigator === "undefined" ? undefined : navigator.mediaDevices
    const onChange = () => {
      // Plugging in a headset changes what "default" means, and a device that was
      // chosen earlier is usually no longer the one on your ears. Follow the
      // system again instead of holding on to a microphone nobody is speaking
      // into — that is what made a call hear nothing but silence.
      setInputDeviceId("")
      setInputDevice("")
      void props.voice.applyDevice("")
      void refreshDevices()
    }
    try {
      media?.addEventListener("devicechange", onChange)
    } catch {
      // Browsers without the event still list devices once.
    }
    onCleanup(() => {
      try {
        media?.removeEventListener("devicechange", onChange)
      } catch {
        // Nothing to remove.
      }
    })
  })

  async function refreshDevices() {
    try {
      setDevices(await listInputDevices())
    } catch {
      setDevices([])
    }
  }

  function changeMicrophone(value: string) {
    setInputDevice(value)
    setInputDeviceId(value)
    void props.voice.applyDevice(value)
  }

  function clearRecent() {
    clearCalls()
    setCalls([])
  }

  function clearFacts() {
    clearMemory()
    setFacts([])
  }

  function changeVoice(value: string) {
    setVoiceID(value)
    setSaved(false)
  }

  function changeSpeed(value: string) {
    setSpeed(value)
    setSaved(false)
  }

  function changeLanguage(value: string) {
    setLanguage(value)
    setSaved(false)
  }

  function changeEngine(value: string) {
    setEngine(value === "phonic" || value === "grok" ? value : "gemini")
    setSaved(false)
  }

  /** While "Change key" is on, the next usable key press becomes the push-to-talk key. Escape cancels. */
  function captureKey(event: KeyboardEvent) {
    if (!capturingKey()) return
    event.preventDefault()
    event.stopPropagation()
    if (event.key === "Escape") {
      setCapturingKey(false)
      return
    }
    if (!isUsablePttKey(event.code)) return
    setPttKey(event.code)
    setCapturingKey(false)
    setSaved(false)
  }

  createEffect(() => {
    if (!capturingKey()) return
    window.addEventListener("keydown", captureKey, true)
    onCleanup(() => window.removeEventListener("keydown", captureKey, true))
  })

  // The idle hang-up choices shared by Grok and Gemini; a saved odd value is listed too.
  const idleChoicesFor = (current: string) => {
    const options = [
      { value: "1", label: "1 minute" },
      { value: "2", label: "2 minutes" },
      { value: "3", label: "3 minutes (default)" },
      { value: "5", label: "5 minutes" },
      { value: "10", label: "10 minutes" },
      { value: "15", label: "15 minutes" },
      { value: "20", label: "20 minutes" },
      { value: "30", label: "30 minutes" },
      { value: "0", label: "Never" },
    ]
    if (!options.some((option) => option.value === current)) {
      options.push({ value: current, label: `${current} minutes` })
    }
    return options
  }
  const idleOptions = createMemo(() => idleChoicesFor(grokIdle()))
  const geminiIdleOptions = createMemo(() => idleChoicesFor(geminiIdle()))

  const grokReadyText = () => {
    const ready = engineReadiness().grok
    if (ready === true) return "Found. Grok Voice can start calls."
    if (ready === false)
      return "Not found. Set the Windows user environment variable XAI_API_KEY, or run `opencode auth login` for xAI, then fully quit and reopen OpenCode Desktop."
    return "Checking whether an xAI key is set…"
  }

  function changeMinutes(value: string) {
    setMaxMinutes(value)
    setSaved(false)
  }

  async function save() {
    const previous = base()
    const next: VoiceSettings = {
      ...(previous ?? { voice: "grant", speed: 1, language: "en", maxMinutes: 0 }),
      voice: voiceID().trim() || "grant",
      speed: Number(speed()) || 1,
      language: language().trim() || "en",
      // 0 is a real choice here: no limit.
      maxMinutes: Number.isFinite(Number(maxMinutes())) ? Math.max(0, Math.round(Number(maxMinutes()))) : 0,
      engine: engine(),
      shareScreen: shareScreen(),
      thinking: thinking(),
      search: search(),
      geminiVoice: geminiVoice(),
      geminiTurnTaking: geminiTurnTaking(),
      geminiIdleMinutes: normalizeIdleChoice(geminiIdle()),
      fallbackToPhonic: fallbackToPhonic(),
      followAlong: followAlong(),
      autoSaveCallState: autoSaveCallState(),
    }
    const withGrok = withGrokSettings(next, {
      grokTurnMode: grokTurnMode(),
      grokVoice: grokVoice(),
      pttKey: pttKey(),
      grokIdleMinutes: normalizeIdleChoice(grokIdle()),
    })

    setSaving(true)
    setError(undefined)
    try {
      await props.voice.saveSettings(withGrok)
      setBase(withGrok)
      setSaved(true)
    } catch {
      setError("Could not save your voice settings. Check that the OpenCode server is running.")
    } finally {
      setSaving(false)
    }
  }

  return (
    <ui.SettingsLayout
      title="Phonic Voice"
      description="Talk to a session with your voice. The coding session answers in short spoken replies."
      actions={
        <ui.Button
          variant="contrast"
          size="small"
          busy={saving()}
          disabled={!loaded()}
          onClick={() => void save()}
        >
          {saved() ? "Saved" : "Save"}
        </ui.Button>
      }
    >
      <ui.SettingsSection
        title="Voice"
        footer={
          <Show when={error()}>
            {(message) => (
              <div
                style={{
                  display: "flex",
                  "align-items": "center",
                  gap: "8px",
                  "flex-wrap": "wrap",
                  "font-size": "13px",
                }}
              >
                <span>{message()}</span>
                <ui.Button size="small" variant="ghost" onClick={() => void load()}>
                  Try again
                </ui.Button>
              </div>
            )}
          </Show>
        }
      >
        <ui.SettingsRow
          id="engine"
          title="Voice engine"
          description="Which service runs the next call. Gemini 4 Live is the default and can see your screen; Phonic is the one that has been in daily use. Grok Voice uses push-to-talk by default: hold Space or the button to talk, and only audio is billed."
        >
          <ui.Select
            label="Voice engine"
            options={engineOptions}
            value={engine()}
            onChange={changeEngine}
            placeholder="Choose an engine"
          />
        </ui.SettingsRow>

        <Show when={engine() === "gemini"}>
          <ui.SettingsRow
            id="share-screen"
            title="Share my screen"
            description="Send one picture of your screen a second while the call runs, so it can see what you are working on. Off by default."
          >
            <ui.Switch
              label="Share my screen"
              checked={shareScreen()}
              onChange={(value) => {
                setShareScreen(value)
                setSaved(false)
              }}
            />
          </ui.SettingsRow>

          <ui.SettingsRow
            id="gemini-voice"
            title="Gemini voice"
            description="Which voice speaks on Gemini calls. A change takes effect on the next call."
          >
            <ui.Select
              label="Gemini voice"
              options={geminiVoiceOptions}
              value={geminiVoice()}
              onChange={(value) => {
                setGeminiVoice(value)
                setSaved(false)
              }}
              placeholder="Puck"
            />
          </ui.SettingsRow>

          <ui.SettingsRow
            id="turn-taking"
            title="Turn-taking (Gemini): push to talk or hands-free"
            description="Push to talk (the default, like Grok): hold Space or the button while you speak and let go to send; Gemini only hears what you hold, so background talk cannot cut in. Hands-free: the microphone stays open and Gemini decides when your turn ends. Patient waits through long, thinking-out-loud turns; snappy answers sooner. Applies from the next call, and you can switch back any time."
          >
            <ui.Select
              label="Turn-taking"
              options={turnTakingOptions}
              value={geminiTurnTaking()}
              onChange={(value) => {
                setGeminiTurnTaking(geminiTurnChoice(value))
                setSaved(false)
              }}
              placeholder="Push to talk"
            />
          </ui.SettingsRow>

          <Show when={geminiTurnTaking() === "ptt"}>
            <ui.SettingsRow
              id="gemini-idle"
              title="Hang up when idle (Gemini)"
              description="In push-to-talk, Gemini drops the connection after this long with no talking, and your next press reconnects and continues the conversation. 1 to 30 minutes; Never keeps the line open. Default: 3 minutes."
            >
              <ui.Select
                label="Hang up when idle (Gemini)"
                options={geminiIdleOptions()}
                value={geminiIdle()}
                onChange={(value) => {
                  setGeminiIdle(String(normalizeIdleChoice(value)))
                  setSaved(false)
                }}
                placeholder="3 minutes"
              />
            </ui.SettingsRow>
          </Show>

          <ui.SettingsRow
            id="thinking"
            title="Deep thinking"
            description="How much background reasoning to allow. More thinking means slower replies but better multi-step answers."
          >
            <ui.Select
              label="Deep thinking"
              options={thinkingOptions}
              value={thinking()}
              onChange={(value) => {
                setThinking(value)
                setSaved(false)
              }}
              placeholder="Minimal"
            />
          </ui.SettingsRow>

          <ui.SettingsRow
            id="fallback"
            title="Fall back to Phonic"
            description="If a Gemini call fails, continue the same call on Phonic and say so. Off by default: an error is more honest than quietly switching engines."
          >
            <ui.Switch
              label="Fall back to Phonic"
              checked={fallbackToPhonic()}
              onChange={(value) => {
                setFallbackToPhonic(value)
                setSaved(false)
              }}
            />
          </ui.SettingsRow>

          <ui.SettingsRow
            id="search"
            title="Google Search (built in)"
            description="Uses Google's own search grounding for current facts. Billed per search after the free monthly allowance."
          >
            <ui.Switch
              label="Google Search"
              checked={search()}
              onChange={(value) => {
                setSearch(value)
                setSaved(false)
              }}
            />
          </ui.SettingsRow>
        </Show>

        <ui.SettingsRow
          id="voice"
          title="Voice"
          description="The Phonic voice id to speak with. Leave empty to use the default voice."
        >
          <ui.TextInput
            label="Voice"
            value={voiceID()}
            placeholder="grant"
            onInput={changeVoice}
            onSubmit={() => void save()}
          />
        </ui.SettingsRow>

        <ui.SettingsRow
          id="microphone"
          title="Microphone"
          description="The input device used for voice calls. System default follows your computer's setting."
        >
          <ui.Select
            label="Microphone"
            options={microphoneOptions()}
            value={inputDevice()}
            onChange={changeMicrophone}
            placeholder="System default"
          />
        </ui.SettingsRow>

        <ui.SettingsRow
          id="follow-along"
          title="Show me what it does"
          description="Browser tabs it opens stay visible so you can watch it work. Off means it works quietly in the background."
        >
          <ui.Switch
            label="Show me what it does"
            checked={followAlong()}
            onChange={(value) => {
              setFollowAlong(value)
              setSaved(false)
            }}
          />
        </ui.SettingsRow>

        <ui.SettingsRow
          id="auto-save-call-state"
          title="Save call state automatically"
          description="At the end of a call, and every ten minutes during a long one, the attached session updates the project's call-state file in Downloads. On by default, so nobody has to ask."
        >
          <ui.Switch
            label="Save call state automatically"
            checked={autoSaveCallState()}
            onChange={(value) => {
              setAutoSaveCallState(value)
              setSaved(false)
            }}
          />
        </ui.SettingsRow>

        <ui.SettingsRow id="speed" title="Speed" description="How fast the voice speaks.">
          <ui.Select
            label="Speed"
            options={speedOptions}
            value={speed()}
            onChange={changeSpeed}
            placeholder="Choose a speed"
          />
        </ui.SettingsRow>

        <ui.SettingsRow
          id="language"
          title="Language"
          description="The two-letter language code the voice listens and speaks in, such as en or es."
        >
          <ui.TextInput
            label="Language"
            value={language()}
            placeholder="en"
            onInput={changeLanguage}
            onSubmit={() => void save()}
          />
        </ui.SettingsRow>

        <ui.SettingsRow
          id="max-minutes"
          title="Maximum call length"
          description="The call ends on its own after this long. You can end it sooner at any time."
        >
          <ui.Select
            label="Maximum call length"
            options={minuteOptions}
            value={maxMinutes()}
            onChange={changeMinutes}
            placeholder="Choose a limit"
          />
        </ui.SettingsRow>
      </ui.SettingsSection>

      <Show when={engine() === "grok"}>
        <ui.SettingsSection
          title="Grok Voice"
        >
          <ui.SettingsRow
            id="grok-voice"
            title="Grok voice"
            description="Which voice speaks on Grok calls. A change takes effect on the next call."
          >
            <ui.Select
              label="Grok voice"
              options={
                grokVoiceOptions.some((option) => option.value === grokVoice())
                  ? grokVoiceOptions
                  : [...grokVoiceOptions, { value: grokVoice(), label: grokVoice() }]
              }
              value={grokVoice()}
              onChange={(value) => {
                setGrokVoice(value)
                setSaved(false)
              }}
              placeholder="Eve"
            />
          </ui.SettingsRow>

          <ui.SettingsRow
            id="grok-turn-mode"
            title="Turn mode (Grok)"
            description="Push-to-talk: hold the button or the key while you speak, and let go to send. Automatic: Grok decides when your turn ends, like a normal call. Push-to-talk is the default for Grok."
          >
            <ui.Select
              label="Turn mode (Grok)"
              options={grokTurnModeOptions}
              value={grokTurnMode()}
              onChange={(value) => {
                setGrokTurnMode(value === "vad" ? "vad" : "ptt")
                setSaved(false)
              }}
              placeholder="Push-to-talk"
            />
          </ui.SettingsRow>

          <Show when={grokTurnMode() === "ptt"}>
            <ui.SettingsRow
              id="ptt-key"
              title="Push-to-talk key"
              description="Hold this key to talk during a Grok push-to-talk call. It only works while that call is live, and not while you are typing in a text box. Default: Space. Pressing it while Grok is speaking interrupts Grok."
            >
              <div style={{ display: "flex", "align-items": "center", gap: "6px" }}>
                <ui.Button
                  size="small"
                  variant={capturingKey() ? "contrast" : "neutral"}
                  onClick={() => setCapturingKey(!capturingKey())}
                >
                  {capturingKey() ? "Press a key… (Esc cancels)" : keyLabel(pttKey())}
                </ui.Button>
                <Show when={pttKey() !== DEFAULT_PTT_KEY && !capturingKey()}>
                  <ui.Button
                    size="small"
                    variant="ghost"
                    onClick={() => {
                      setPttKey(DEFAULT_PTT_KEY)
                      setSaved(false)
                    }}
                  >
                    Reset
                  </ui.Button>
                </Show>
              </div>
            </ui.SettingsRow>
          </Show>

          <Show when={grokTurnMode() === "ptt"}>
            <ui.SettingsRow
              id="grok-idle"
              title="Hang up when idle"
              description="In push-to-talk, Grok drops the connection after this long with no talking, and your next press reconnects and continues the conversation. Idle time is not billed in push-to-talk. 1 to 30 minutes; Never keeps the line open."
            >
              <ui.Select
                label="Hang up when idle"
                options={idleOptions()}
                value={grokIdle()}
                onChange={(value) => {
                  setGrokIdle(String(normalizeIdleChoice(value)))
                  setSaved(false)
                }}
                placeholder="3 minutes"
              />
            </ui.SettingsRow>
          </Show>

          <ui.SettingsRow
            id="grok-cost"
            title="Cost estimate (Grok)"
            description={
              grokTurnMode() === "ptt"
                ? "Push-to-talk is billed only for audio sent and received, at $0.08 per audio minute. Silence and idle time are free. Example: 10 minutes of you talking plus 15 minutes of Grok talking in an hour is about $2.00. Each typed message is $0.004; tool results are free."
                : "Automatic turn-taking is billed for the whole time the call is open, at $0.08 per minute (about $4.80 an hour), even while nobody talks. Switch to push-to-talk to pay only for audio."
            }
          />

          <ui.SettingsRow
            id="grok-ready"
            title="xAI key"
            description={grokReadyText()}
          >
            <ui.Button size="small" variant="ghost" onClick={() => void refreshReadiness(ctx.client, 0)}>
              Check again
            </ui.Button>
          </ui.SettingsRow>
        </ui.SettingsSection>
      </Show>

      <ui.SettingsSection
        title="Memory"
        footer={
          <Show when={facts().length > 0}>
            <div style={{ display: "flex", "justify-content": "flex-end" }}>
              <ui.Button size="small" variant="ghost" onClick={clearFacts}>
                Forget all
              </ui.Button>
            </div>
          </Show>
        }
      >
        <Show
          when={facts().length > 0}
          fallback={
            <ui.SettingsRow
              title="Nothing saved yet"
              description={'On a call, say "remember that ..." and it is kept for later calls.'}
            />
          }
        >
          <For each={facts().slice(0, 6)}>
            {(fact) => <ui.SettingsRow title={fact.text} description={callTime(fact.at)} />}
          </For>
        </Show>
      </ui.SettingsSection>

      <ui.SettingsSection
        title="Recent calls"
        footer={
          <Show when={calls().length > 0}>
            <div style={{ display: "flex", "justify-content": "flex-end" }}>
              <ui.Button size="small" variant="ghost" onClick={clearRecent}>
                Clear
              </ui.Button>
            </div>
          </Show>
        }
      >
        <Show
          when={calls().length > 0}
          fallback={
            <ui.SettingsRow
              title="No calls yet"
              description="Finished calls appear here with their time, length and how they ended."
            />
          }
        >
          <For each={calls().slice(0, 3)}>
            {(call) => (
              <ui.SettingsRow
                title={callTime(call.startedAt)}
                description={`${callLength(call)} · ${call.turns.length} ${call.turns.length === 1 ? "turn" : "turns"} · ${endingLabels[call.ending]}`}
              />
            )}
          </For>
        </Show>
      </ui.SettingsSection>
    </ui.SettingsLayout>
  )
}
