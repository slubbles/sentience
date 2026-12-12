import {
  Command,
  ComposerPill,
  Panel,
  Plugin,
  SettingsPage,
  Slot,
  type PanelTab,
} from "@opencode/plugin/gui"
import { createVoiceStore, formatClock } from "./gui/state"
import { VoicePanel } from "./gui/panel"
import { PushToTalkKeys } from "./gui/ptt-button"
import { VoiceSettingsPage } from "./gui/settings"
import {
  engineReadiness,
  grokTurnMode,
  keyLabel,
  pttKey,
  refreshReadiness,
  savedEngine,
  withGrokSettings,
  type VoiceEngine,
} from "./gui/grok-ptt"

export default Plugin.define({
  i18n: {
    en: {
      "command.start": "Start voice call",
      "command.description": "Talk to the current session with your voice",
      "pill.call": "Call",
      "pill.live": "Voice live",
      "panel.title": "Voice",
      "settings.title": "Phonic Voice",
    },
  },
  setup(ctx) {
    const voice = createVoiceStore({
      client: () => ctx.client,
      sessionID: () => ctx.sessions.current()?.id,
    })

    const panelKey = `${ctx.id}:voice`

    // The engine pill needs the saved settings before it can show a choice.
    void voice.loadSettings().catch(() => undefined)
    void refreshReadiness(ctx.client)

    /** Saves a different engine, keeping every other setting as it is. */
    const chooseEngine = (engine: VoiceEngine) => {
      const current = voice.settings()
      if (!current) return
      void voice.saveSettings(withGrokSettings(current, { engine })).catch(() => undefined)
    }

    const engineLabel = (engine: VoiceEngine) =>
      engine === "gemini" ? "Gemini 4 Live" : engine === "grok" ? "Grok Voice" : "Phonic 1.1"

    const voiceTab: PanelTab = {
      id: "voice",
      get title() {
        return ctx.t("panel.title")
      },
      closable: "compact",
      fallback: true,
    }

    ctx.add(
      Command,
      (): Command => ({
        id: "start",
        title: ctx.t("command.start"),
        description: ctx.t("command.description"),
        keywords: "voice call microphone phonic",
        section: "session",
        bind: "ctrl+shift+v",
        enabled: !!ctx.sessions.current(),
        run: async () => {
          const session = ctx.sessions.current()
          if (!session) return
          ctx.layout.open(panelKey, session, { background: true })
          await voice.start(session.id)
        },
      }),
    )

    ctx.add(ComposerPill, {
      id: "voice",
      show: (input) => {
        if (!voice.active()) {
          return {
            label: ctx.t("pill.call"),
            icon: "waveform",
            title: "Start a voice call",
            run: () => {
              ctx.layout.open(panelKey, input.session, { background: true })
              void voice.start(input.session.id)
            },
          }
        }

        if (!voice.live()) return undefined
        const sessionID = voice.sessionID()
        if (sessionID && sessionID !== input.session.id) return undefined

        return {
          label: `${ctx.t("pill.live")} ${formatClock(voice.elapsed())}`,
          icon: "waveform",
          tone: voice.muted() ? "warning" : "success",
          title: voice.muted() ? "Voice live, muted. Click to unmute." : "Voice live. Click to mute.",
          run: () => voice.toggleMute(),
        }
      },
    })

    // Which service runs the call, beside the call pill and above the composer.
    ctx.add(ComposerPill, {
      id: "engine",
      order: 10,
      show: () => {
        const settings = voice.settings()
        const engine = savedEngine(settings)
        const grokKey = engineReadiness().grok
        const grokNote = grokKey === false ? "no xAI key" : undefined
        const pttHint =
          engine === "grok" && grokTurnMode(settings) === "ptt"
            ? ` Push-to-talk: after pressing Call, hold ${keyLabel(pttKey(settings))} or the Hold to talk button in the Voice panel to speak.`
            : ""
        const keyNote = engine === "grok" && grokKey === false ? " No xAI key found." : ""
        return {
          label: engineLabel(engine) + (engine === "grok" && grokKey === false ? " · no xAI key" : ""),
          tone: engine === "grok" && grokKey === false ? ("warning" as const) : undefined,
          title: `Voice engine for calls. Pick the one the next call uses.${pttHint}${keyNote}`,
          rows: [
            {
              id: "phonic",
              label: "Phonic 1.1",
              detail: engine === "phonic" ? "current" : undefined,
              run: () => chooseEngine("phonic"),
            },
            {
              id: "gemini",
              label: "Gemini 4 Live",
              detail: engine === "gemini" ? "current" : undefined,
              run: () => chooseEngine("gemini"),
            },
            {
              id: "grok",
              label: "Grok Voice",
              detail: [engine === "grok" ? "current" : undefined, grokNote].filter(Boolean).join(" · ") || undefined,
              run: () => chooseEngine("grok"),
            },
          ],
        }
      },
    })

    ctx.add(Panel, {
      id: "voice",
      region: "side",
      width: "narrow",
      mobile: {
        get title() {
          return ctx.t("panel.title")
        },
        order: 40,
        kind: "menu",
        icon: "waveform",
      },
      list: (input) => (input.open.includes("voice") ? [voiceTab] : []),
      render: (props) => <VoicePanel voice={voice} session={props.session} />,
    })

    // No floating call card (removed on request): the side panel holds the call
    // controls. This slot renders nothing; it only keeps the push-to-talk key
    // listening for the whole window, panel open or not.
    ctx.add(Slot, {
      at: "window.bottom",
      render: () => <PushToTalkKeys voice={voice} />,
    })

    ctx.add(SettingsPage, {
      id: "phonic-voice",
      icon: "waveform",
      get title() {
        return ctx.t("settings.title")
      },
      get entries() {
        return [
          {
            id: "engine",
            title: "Voice engine",
            description: "Phonic, Gemini 4 Live or Grok Voice.",
          },
          {
            id: "share-screen",
            title: "Share my screen",
            description: "Let the call see your screen, one picture a second.",
          },
          {
            id: "voice",
            title: "Voice",
            description: "The Phonic voice id to speak with.",
          },
          {
            id: "follow-along",
            title: "Show me what it does",
            description: "Keep the browser tabs it works in visible instead of in the background.",
          },
          {
            id: "speed",
            title: "Speed",
            description: "How fast the voice speaks.",
          },
          {
            id: "language",
            title: "Language",
            description: "The language the voice listens and speaks in.",
          },
          {
            id: "max-minutes",
            title: "Maximum call length",
            description: "How long a voice call can run.",
          },
        ]
      },
      render: () => <VoiceSettingsPage voice={voice} />,
    })

    return () => voice.dispose()
  },
})
