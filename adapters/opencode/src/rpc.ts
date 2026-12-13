import { Schema } from "effect"
import { Rpc } from "@opencode/plugin/rpc"

export interface VoiceSettings {
  voice: string
  speed: number
  language: string
  maxMinutes: number
  /** Which engine runs the call: "phonic", "gemini" or "grok". */
  engine?: string
  /** Grok only: "ptt" (hold to talk, default) or "vad" (server detects turns). */
  grokTurnMode?: string
  /** Grok only: the built-in voice id, default "eve". */
  grokVoice?: string
  /** Grok push-to-talk key, as a KeyboardEvent.code (default "Space"). */
  pttKey?: string
  /** Grok push-to-talk: hang up after this many idle minutes, redial on the next press (0 = never; default 3). */
  grokIdleMinutes?: number
  /** Gemini only: let it see the screen while the call runs. */
  shareScreen?: boolean
  /** Gemini only: how much background thinking to allow. */
  thinking?: string
  /** Gemini only: use Google Search grounding. */
  search?: boolean
  /** Gemini only: the voice name. */
  geminiVoice?: string
  /**
   * Gemini only: "ptt" (push-to-talk, the default, like Grok), "patient"
   * (hands-free; waits through long, um-filled turns) or "snappy" (hands-free;
   * answers sooner). Reversible at any time in Settings.
   */
  geminiTurnTaking?: string
  /**
   * Gemini push-to-talk: hang up after this many idle minutes, redial on the next
   * press (0 = never; default 3). Separate from Grok's grokIdleMinutes.
   */
  geminiIdleMinutes?: number
  /**
   * If Gemini fails, continue the call on Phonic instead of stopping. Off by
   * default: an error is more honest than silently running a different engine.
   */
  fallbackToPhonic?: boolean
  /**
   * Show the small call card on top of other apps (Chrome, the editor) during a
   * call. On by default; it is a separate topmost window, not part of OpenCode.
   */
  widgetOverlay?: boolean
  /**
   * Bring what the call is doing to the front: browser tabs it opens stay
   * visible, so the developer can watch instead of finding it later. On by
   * default; off means it works quietly in the background.
   */
  followAlong?: boolean
  /**
   * At the end of a call (and at checkpoints), ask the attached session to
   * update the project's call-state file in Downloads. On by default; this is
   * what makes "it saved itself" true instead of a manual ritual.
   */
  autoSaveCallState?: boolean
  agentID?: string
}

export interface WebResult {
  title: string
  url: string
  snippet: string
}

export interface WebPage {
  title: string
  url: string
  text: string
}

export interface FileEntry {
  name: string
  /** "file" or "dir". */
  kind: string
  size: number
}

export interface DirListing {
  /** Workspace-relative path that was listed; "" is the root. */
  path: string
  entries: FileEntry[]
  note?: string
}

export interface FileText {
  path: string
  text: string
  lines: number
  truncated: boolean
}

export interface CommandRun {
  command: string
  output: string
  exitCode: number
  timedOut: boolean
}

/** A picture the voice agent can be shown: a screenshot or a frame grab. */
export interface Shot {
  /** Absolute path the window can hand to the session as a file: URL. */
  path: string
  width: number
  height: number
  /** What was captured, in a few words. */
  label: string
  /** Where the picture starts on the virtual desktop; negative with a monitor to the left. */
  left: number
  top: number
}

/** Frames pulled out of a video, tiled into one image so one look sees the arc. */
export interface VideoFrames {
  /** The contact sheet, or the single frame when there is only one. */
  path: string
  width: number
  height: number
  /** Total length in seconds. */
  duration: number
  frames: number
  label: string
}

/** What a video's audio does, measured rather than guessed. */
export interface AudioReport {
  duration: number
  /** Integrated loudness in LUFS, or null when there is no audio track. */
  loudness: number | null
  /** True peak in dBFS. */
  peak: number | null
  /** Seconds that are effectively silent. */
  silence: number
  /** Seconds where the signal is clipped. */
  clipped: number
  hasAudio: boolean
  /** One plain sentence summarising the numbers. */
  summary: string
}

export interface PhonicApi {
  token(input: { ttlSeconds?: number }): Promise<{ token: string; expiresAt: string }>
  /** Mints a single-use Gemini token so the window never holds the API key. */
  geminiToken(input: { model?: string }): Promise<{ token: string; url: string; model: string }>
  /** Gemini fallback health: is a Phonic key saved? Never returns the key itself. */
  geminiFallbackReady(input: Record<string, never>): Promise<{ phonicKey: boolean }>
  /** Mints a short-lived xAI client secret so the window never holds the xAI key. */
  grokToken(input: Record<string, never>): Promise<{ token: string; url: string; model: string; problem?: string; detail?: string }>
  /** Whether an xAI key is configured, and where it was found. Never returns the key itself. */
  grokReady(input: Record<string, never>): Promise<{ key: boolean; source?: string }>
  /** Whether each engine has a key saved. Booleans only. */
  engineReadiness(input: Record<string, never>): Promise<{ grok: boolean; gemini: boolean; phonic: boolean }>
  agent(): Promise<{ agentID: string; agentName: string; voice: string; sampleRate: number; prompt: string }>
  settings(): Promise<VoiceSettings>
  saveSettings(input: VoiceSettings): Promise<void>
  /** The remembered facts, kept on the server so clearing the window keeps them. */
  memory(): Promise<{ facts: string[] }>
  saveMemory(input: { facts: string[] }): Promise<void>
  /**
   * The call journal, mirrored to the server so the main session can read what
   * a past call actually said. The window keeps its own copy; this is the
   * backup the coding assistant can read.
   */
  journal(): Promise<{ text: string }>
  saveJournal(input: { text: string; project?: string }): Promise<void>
  /**
   * The standing project state file (`Downloads/<project>-call-state.md`), read
   * by the server so the call prompt can carry it without a sandbox detour.
   */
  callState(input: { sessionDir: string }): Promise<{ text: string }>
  webSearch(input: { query: string }): Promise<{ results: WebResult[] }>
  webFetch(input: { url: string }): Promise<WebPage>
  listFiles(input: { path?: string; limit?: number; sessionID?: string }): Promise<DirListing>
  readFile(input: {
    path: string
    fromLine?: number
    maxLines?: number
    sessionID?: string
  }): Promise<FileText>
  runCommand(input: {
    command: string
    timeoutSeconds?: number
    sessionID?: string
  }): Promise<CommandRun>
  /** Captures the screen, or one window, as a PNG. */
  screenshot(input: { window?: string }): Promise<Shot>
  /**
   * One screen frame ready for a vision model: JPEG, base64, downscaled.
   * Separate from `screenshot` so the window never handles a file path.
   */
  screenFrame(input: { maxWidth?: number; quality?: number }): Promise<{
    jpeg: string
    width: number
    height: number
    /** The real screen size, so a click can be scaled back to it. */
    screenWidth: number
    screenHeight: number
    /** Where that screen starts: with a second monitor to the left it is negative. */
    screenLeft: number
    screenTop: number
  }>
  /** Pulls evenly spaced frames out of a video and tiles them into one image. */
  videoFrames(input: { path: string; count?: number; sessionID?: string }): Promise<VideoFrames>
  /** Measures a media file's audio: loudness, peaks, silence and clipping. */
  audioReport(input: { path: string; sessionID?: string }): Promise<AudioReport>
  /** What a voiceover actually says, transcribed by Gemini. */
  transcribe(input: { path: string; sessionID?: string }): Promise<{
    text: string
    seconds: number
    truncated: boolean
  }>
  /** Drives the machine: click, hold, type, press a key, or bring a window forward. */
  machine(input: {
    action: "click" | "hold" | "type" | "key" | "focus" | "scroll"
    x?: number
    y?: number
    text?: string
    key?: string
    window?: string
    amount?: number
    /** Clicks to make: 1 normally, 2 to open something. */
    count?: number
    /** How long to hold the button down, in milliseconds. */
    holdMs?: number
  }): Promise<{ ok: boolean; note: string }>
  /**
   * The accessibility layer: read and drive the controls of the window in front
   * by name, rather than guessing where they are on screen.
   */
  ui(input: {
    action: "windows" | "read" | "press" | "set"
    name?: string
    text?: string
    limit?: number
    /** Where to continue a long listing, as a count of controls. */
    offset?: number
    /** The number read_window showed, when a name is ambiguous. */
    index?: number
  }): Promise<{
    window?: string
    windows?: Array<{ title: string; process: string }>
    elements?: Array<{ index: number; name: string; kind: string; enabled: boolean; offscreen: boolean }>
    /** How many named controls the window has in total. */
    total?: number
    hasMore?: boolean
    ok?: boolean
    note?: string
  }>
  /**
   * The always-on-top card: the window pushes a snapshot and this server fans
   * it out to a small separate window, so it stays visible over Chrome and the
   * editor during a call.
   */
  widget(input: {
    active: boolean
    status?: string
    user?: string
    assistant?: string
    muted?: boolean
    sharing?: boolean
    elapsed?: number
    engine?: string
  }): Promise<{ ok: boolean }>
  /** Button presses from the external card: mute, end, or hide. */
  widgetCommand(input: {}): Promise<{ command?: string }>
  /**
   * The Sentience memory bridge, run on the server so the window bundle needs
   * no Node modules. Actions: info, tool, log, flush, gemini; payload and
   * answer are JSON text.
   */
  sentience(input: { action: string; payload?: string }): Promise<{ json: string }>
}

/**
 * Effect schemas are the source of truth. Each one is also exposed through the
 * Standard Schema interface because the Promise RPC registration type
 * (`Rpc.PortableDefinition`) accepts Standard Schema and JSON Schema values.
 * The wrapper keeps Effect's schema object intact, so both runtimes see it.
 */
const TokenInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    ttlSeconds: Schema.optionalKey(Schema.Int),
  }),
)

const TokenOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    token: Schema.String,
    expiresAt: Schema.String,
  }),
)

const AgentOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    agentID: Schema.String,
    agentName: Schema.String,
    voice: Schema.String,
    sampleRate: Schema.Int,
    /** The base system prompt; the window appends remembered facts per call. */
    prompt: Schema.String,
  }),
)

const Settings = Schema.toStandardSchemaV1(
  Schema.Struct({
    voice: Schema.String,
    speed: Schema.Number,
    language: Schema.String,
    maxMinutes: Schema.Int,
    engine: Schema.optionalKey(Schema.String),
    shareScreen: Schema.optionalKey(Schema.Boolean),
    thinking: Schema.optionalKey(Schema.String),
    search: Schema.optionalKey(Schema.Boolean),
    geminiVoice: Schema.optionalKey(Schema.String),
    geminiTurnTaking: Schema.optionalKey(Schema.String),
    geminiIdleMinutes: Schema.optionalKey(Schema.Number),
    grokTurnMode: Schema.optionalKey(Schema.String),
    grokVoice: Schema.optionalKey(Schema.String),
    pttKey: Schema.optionalKey(Schema.String),
    grokIdleMinutes: Schema.optionalKey(Schema.Number),
    fallbackToPhonic: Schema.optionalKey(Schema.Boolean),
    widgetOverlay: Schema.optionalKey(Schema.Boolean),
    followAlong: Schema.optionalKey(Schema.Boolean),
    autoSaveCallState: Schema.optionalKey(Schema.Boolean),
    agentID: Schema.optionalKey(Schema.String),
  }),
)

const Empty = Schema.toStandardSchemaV1(Schema.Struct({}))

const MemoryOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    facts: Schema.Array(Schema.String),
  }),
)

const MemoryInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    facts: Schema.Array(Schema.String),
  }),
)

const JournalInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    text: Schema.String,
    /** The project slug, so the server can mirror a readable roll to Downloads. */
    project: Schema.optionalKey(Schema.String),
  }),
)

const JournalOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    text: Schema.String,
  }),
)

const CallStateInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    sessionDir: Schema.String,
  }),
)

const CallStateOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    text: Schema.String,
  }),
)

const SentienceInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    action: Schema.String,
    payload: Schema.optionalKey(Schema.String),
  }),
)

const SentienceOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    json: Schema.String,
  }),
)

const GeminiTokenInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    model: Schema.optionalKey(Schema.String),
  }),
)

/** Gemini fallback health: only a yes/no, never the key. */
const GeminiFallbackReadyOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    phonicKey: Schema.Boolean,
  }),
)

const GrokTokenOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    token: Schema.String,
    url: Schema.String,
    model: Schema.String,
    /** Set instead of a token when minting failed: no_key, rejected, quota, unreachable or bad_response. */
    problem: Schema.optionalKey(Schema.String),
    /** A plain sentence for the developer. Never contains the key. */
    detail: Schema.optionalKey(Schema.String),
  }),
)

/** Which engines have a key. Booleans only, never a key. */
const EngineReadinessOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    grok: Schema.Boolean,
    gemini: Schema.Boolean,
    phonic: Schema.Boolean,
  }),
)

const GrokReadyOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    key: Schema.Boolean,
    /** Where the key was found: environment, windows-user, windows-machine, opencode-auth, or none. */
    source: Schema.optionalKey(Schema.String),
  }),
)

const GeminiTokenOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    token: Schema.String,
    url: Schema.String,
    model: Schema.String,
  }),
)

const SearchInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    query: Schema.String,
  }),
)

const SearchOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    results: Schema.Array(
      Schema.Struct({
        title: Schema.String,
        url: Schema.String,
        snippet: Schema.String,
      }),
    ),
  }),
)

const FetchInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    url: Schema.String,
  }),
)

const FetchOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    title: Schema.String,
    url: Schema.String,
    text: Schema.String,
  }),
)

const ListFilesInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    path: Schema.optionalKey(Schema.String),
    limit: Schema.optionalKey(Schema.Int),
    sessionID: Schema.optionalKey(Schema.String),
  }),
)

const ListFilesOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    path: Schema.String,
    entries: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        kind: Schema.String,
        size: Schema.Int,
      }),
    ),
    note: Schema.optionalKey(Schema.String),
  }),
)

const ReadFileInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    path: Schema.String,
    fromLine: Schema.optionalKey(Schema.Int),
    maxLines: Schema.optionalKey(Schema.Int),
    sessionID: Schema.optionalKey(Schema.String),
  }),
)

const ReadFileOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    path: Schema.String,
    text: Schema.String,
    lines: Schema.Int,
    truncated: Schema.Boolean,
  }),
)

const RunCommandInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    command: Schema.String,
    timeoutSeconds: Schema.optionalKey(Schema.Int),
    sessionID: Schema.optionalKey(Schema.String),
  }),
)

const RunCommandOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    command: Schema.String,
    output: Schema.String,
    exitCode: Schema.Int,
    timedOut: Schema.Boolean,
  }),
)

const MachineInput = Schema.toStandardSchemaV1(  Schema.Struct({
    action: Schema.Literals(["click", "hold", "type", "key", "focus", "scroll"]),
    x: Schema.optionalKey(Schema.Int),
    y: Schema.optionalKey(Schema.Int),
    text: Schema.optionalKey(Schema.String),
    key: Schema.optionalKey(Schema.String),
    window: Schema.optionalKey(Schema.String),
    amount: Schema.optionalKey(Schema.Int),
    count: Schema.optionalKey(Schema.Int),
    holdMs: Schema.optionalKey(Schema.Int),
  }),
)

const UiInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    action: Schema.Literals(["windows", "read", "press", "set"]),
    name: Schema.optionalKey(Schema.String),
    text: Schema.optionalKey(Schema.String),
    limit: Schema.optionalKey(Schema.Int),
    offset: Schema.optionalKey(Schema.Int),
    index: Schema.optionalKey(Schema.Int),
  }),
)

const UiOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    window: Schema.optionalKey(Schema.String),
    windows: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          title: Schema.String,
          process: Schema.String,
        }),
      ),
    ),
    elements: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          index: Schema.Int,
          name: Schema.String,
          kind: Schema.String,
          enabled: Schema.Boolean,
          offscreen: Schema.Boolean,
        }),
      ),
    ),
    total: Schema.optionalKey(Schema.Int),
    hasMore: Schema.optionalKey(Schema.Boolean),
    ok: Schema.optionalKey(Schema.Boolean),
    note: Schema.optionalKey(Schema.String),
  }),
)

const MachineOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    ok: Schema.Boolean,
    note: Schema.String,
  }),
)

const WidgetInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    active: Schema.Boolean,
    status: Schema.optionalKey(Schema.String),
    user: Schema.optionalKey(Schema.String),
    assistant: Schema.optionalKey(Schema.String),
    muted: Schema.optionalKey(Schema.Boolean),
    sharing: Schema.optionalKey(Schema.Boolean),
    elapsed: Schema.optionalKey(Schema.Number),
    engine: Schema.optionalKey(Schema.String),
  }),
)

const WidgetOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    ok: Schema.Boolean,
  }),
)

const WidgetCommandOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    command: Schema.optionalKey(Schema.String),
  }),
)

const ShotInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    window: Schema.optionalKey(Schema.String),
  }),
)

const ShotOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    path: Schema.String,
    width: Schema.Int,
    height: Schema.Int,
    label: Schema.String,
    left: Schema.Int,
    top: Schema.Int,
  }),
)

const FrameInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    maxWidth: Schema.optionalKey(Schema.Int),
    quality: Schema.optionalKey(Schema.Int),
  }),
)

const FrameOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    jpeg: Schema.String,
    width: Schema.Int,
    height: Schema.Int,
    screenWidth: Schema.Int,
    screenHeight: Schema.Int,
    screenLeft: Schema.Int,
    screenTop: Schema.Int,
  }),
)

const FramesInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    path: Schema.String,
    count: Schema.optionalKey(Schema.Int),
    sessionID: Schema.optionalKey(Schema.String),
  }),
)

const FramesOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    path: Schema.String,
    width: Schema.Int,
    height: Schema.Int,
    duration: Schema.Number,
    frames: Schema.Int,
    label: Schema.String,
  }),
)

const AudioInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    path: Schema.String,
    sessionID: Schema.optionalKey(Schema.String),
  }),
)

const AudioOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    duration: Schema.Number,
    loudness: Schema.NullOr(Schema.Number),
    peak: Schema.NullOr(Schema.Number),
    silence: Schema.Number,
    clipped: Schema.Number,
    hasAudio: Schema.Boolean,
    summary: Schema.String,
  }),
)

const TranscribeInput = Schema.toStandardSchemaV1(
  Schema.Struct({
    path: Schema.String,
    sessionID: Schema.optionalKey(Schema.String),
  }),
)

const TranscribeOutput = Schema.toStandardSchemaV1(
  Schema.Struct({
    text: Schema.String,
    seconds: Schema.Number,
    truncated: Schema.Boolean,
  }),
)

/**
 * Server-side contract for the Phonic Voice window.
 *
 * The shipped `@opencode/plugin` (2.4.3) exposes `Rpc.define`, not the
 * `Contract.define<Api, Id>` form that an earlier revision of docs/contract.md
 * sketched. The window calls the same object through `ctx.client.rpc(Phonic)`.
 */
export const Phonic = Rpc.define({
  id: "phonic-voice.api",
  methods: {
    token: {
      input: TokenInput,
      output: TokenOutput,
    },
    geminiToken: {
      input: GeminiTokenInput,
      output: GeminiTokenOutput,
    },
    geminiFallbackReady: {
      input: Empty,
      output: GeminiFallbackReadyOutput,
    },
    grokToken: {
      input: Empty,
      output: GrokTokenOutput,
    },
    grokReady: {
      input: Empty,
      output: GrokReadyOutput,
    },
    engineReadiness: {
      input: Empty,
      output: EngineReadinessOutput,
    },
    agent: {
      input: Empty,
      output: AgentOutput,
    },
    settings: {
      input: Empty,
      output: Settings,
    },
    saveSettings: {
      input: Settings,
      output: Empty,
    },
    memory: {
      input: Empty,
      output: MemoryOutput,
    },
    saveMemory: {
      input: MemoryInput,
      output: Empty,
    },
    journal: {
      input: Empty,
      output: JournalOutput,
    },
    saveJournal: {
      input: JournalInput,
      output: Empty,
    },
    callState: {
      input: CallStateInput,
      output: CallStateOutput,
    },
    webSearch: {
      input: SearchInput,
      output: SearchOutput,
    },
    webFetch: {
      input: FetchInput,
      output: FetchOutput,
    },
    listFiles: {
      input: ListFilesInput,
      output: ListFilesOutput,
    },
    readFile: {
      input: ReadFileInput,
      output: ReadFileOutput,
    },
    runCommand: {
      input: RunCommandInput,
      output: RunCommandOutput,
    },
    screenshot: {
      input: ShotInput,
      output: ShotOutput,
    },
    screenFrame: {
      input: FrameInput,
      output: FrameOutput,
    },
    videoFrames: {
      input: FramesInput,
      output: FramesOutput,
    },
    audioReport: {
      input: AudioInput,
      output: AudioOutput,
    },
    transcribe: {
      input: TranscribeInput,
      output: TranscribeOutput,
    },
    machine: {
      input: MachineInput,
      output: MachineOutput,
    },
    ui: {
      input: UiInput,
      output: UiOutput,
    },
    widget: {
      input: WidgetInput,
      output: WidgetOutput,
    },
    widgetCommand: {
      input: Empty,
      output: WidgetCommandOutput,
    },
    sentience: {
      input: SentienceInput,
      output: SentienceOutput,
    },
  },
  events: {},
})
