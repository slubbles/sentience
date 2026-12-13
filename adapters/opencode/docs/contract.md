# Phonic Voice - build contract

Everything below is the agreed interface between modules. Do not change a signature
without updating this file and telling the integrator.

## Identity

- Plugin id: `phonic-voice`
- Package: `opencode-phonic-voice` at `~/.config/opencode/plugins/phonic-voice`
- GUI export: `./gui-experimental` -> `dist/gui-experimental.cjs` (built by vite)
- Server export: `.` -> `src/index.ts`

## Secrets

- Phonic API key lives ONLY in `~/.config/opencode/.phonic-key` (one line).
- Server reads it with `node:fs`. The window never sees it.
- Window receives only short-lived session tokens (`POST https://api.phonic.ai/v1/auth/session_token`, ttl 300s).
- Never log the key or a token.

## Audio contract

- Wire format: base64 of little-endian Int16 PCM.
- Input (mic) and output (speaker) sample rate is decided by the Phonic agent config.
  Default to 16000 Hz in and out; keep it a single constant in `src/voice/protocol.ts`.
- Frame size: 20 ms. The mic module emits exactly one base64 frame per 20 ms.
- Playback must be gapless: queue chunks on one AudioContext clock.

## Module contracts

### `src/voice/protocol.ts` (Agent A)

```ts
export const SAMPLE_RATE: 16000 | 24000
export const FRAME_MS = 20

export type CallPhase = "idle" | "connecting" | "live" | "reconnecting" | "ending" | "failed"
export type CallActivity = "quiet" | "user" | "thinking" | "speaking"

export type Transcript = { role: "user" | "assistant"; text: string; final: boolean }
export type ToolCall = { id: string; name: string; parameters: Record<string, unknown> }
export type CallFailure = { kind: string; message: string }

export type PhonicEvent =
  | { type: "phase"; phase: CallPhase }
  | { type: "activity"; activity: CallActivity }
  | { type: "transcript"; transcript: Transcript }
  | { type: "tool"; call: ToolCall }
  | { type: "failure"; failure: CallFailure }
```

### `src/voice/phonic.ts` (Agent A)

```ts
export type ToolHandler = (call: ToolCall) => Promise<unknown>

export interface StartCallOptions {
  token: string
  agent: string
  tools: InlineTool[]
  handlers: {
    onAudio(base64: string): void
    onEvent(event: PhonicEvent): void
    onTool(call: ToolCall): Promise<unknown>
  }
  signal?: AbortSignal
}

export interface CallHandle {
  sendAudio(base64: string): void
  say(text: string): void          // client "say" message, speaks a line
  mute(muted: boolean): void
  end(): void
}

export function startCall(options: StartCallOptions): CallHandle
```

Rules: reconnect once with backoff on abnormal close; emit `phase` transitions;
never throw from the socket loop; surface failures as events.

### `src/voice/audio.ts` (Agent B)

```ts
export interface Microphone {
  stop(): void
  setMuted(muted: boolean): void
  level(): number                 // 0..1
}

export async function startMicrophone(
  onFrame: (base64Pcm16: string) => void,
  options?: { sampleRate?: number; frameMs?: number },
): Promise<Microphone>

export interface Player {
  push(base64Pcm16: string): void
  flush(): void
  stop(): void
  level(): number                 // 0..1
}

export function createPlayer(sampleRate?: number): Player
```

Mic uses `getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })`
plus an AudioWorklet (inline via Blob URL, no extra asset file). Downsample to the target rate.
Player decodes Int16 PCM, schedules buffers back-to-back on one AudioContext.

### `src/voice/bridge.ts` (Agent C)

```ts
export interface AskResult { text: string; truncated: boolean; timedOut: boolean }

export async function askSession(input: {
  client: OpenCodeClient          // ctx.client from the plugin
  sessionID: string
  text: string
  timeoutMs?: number              // default 120_000
  signal?: AbortSignal
}): Promise<AskResult>

export function speakable(text: string, maxChars?: number): string
```

`askSession` posts a normal user prompt (`client.session.prompt`), waits for the
assistant message to finish (poll session messages or the event stream), and
returns the final assistant text. On timeout return `{ timedOut: true, text: "" }`.
`speakable` strips code fences, diffs, file paths, URLs, and markdown, collapses
whitespace, and truncates on a word boundary.

### `src/index.ts` + `src/rpc.ts` (Agent C)

Server plugin `Plugin.define({ id: "phonic-voice", setup(ctx) })` with RPC:

```ts
// rpc.ts - server RPC, NOT the GUI Contract. Real API (verified in @opencode/plugin 2.4.3):
// import { Rpc } from "@opencode/plugin"
// export const Phonic = Rpc.define({ methods: { token: { input: ..., output: ... } } })
// Server: ctx.rpc.register(Phonic, handlers)
// Window: ctx.client.rpc(Phonic).token({})
export const Phonic = Rpc.define({ methods: { /* see src/rpc.ts */ } })

export interface PhonicApi {
  token(input: { ttlSeconds?: number }): Promise<{ token: string; expiresAt: string }>
  agent(): Promise<{ agentID: string; agentName: string; voice: string; sampleRate: number }>
  settings(): Promise<VoiceSettings>
  saveSettings(input: VoiceSettings): Promise<void>
}

export interface VoiceSettings {
  voice: string
  speed: number
  language: string
  maxMinutes: number
  agentID?: string
}
```

Server responsibilities: read key file, mint session tokens, create the Phonic agent
once (`POST /v1/agents`) with the coding persona and `ask_opencode` / `stay_silent` /
`end_the_call` tools, persist the agent id + settings in `ctx.storage`.

### `src/gui.tsx` + `src/gui/*` (Agent D)

- `Command` "Start voice call" with bind `ctrl+shift+v`, plus a `ComposerPill` while live.
- `Panel` (region "side") titled Voice: captions, mic level, Mute, End, timer, cost.
- `SettingsPage` under Extensions: voice, speed, language, max minutes.
- States and errors rendered in plain words.

Use `usePlugin`, `ctx.ui.*`, `ctx.client.rpc(Phonic)`. No secrets in the window.

## Non-negotiables

- No OpenAI or xAI calls anywhere.
- `ask_opencode` input limit: 2000 characters, refuse and ask the caller to shorten.
- Voice replies are spoken summaries, never code.
- Everything must typecheck with `npx tsc --noEmit` and build with `npx vite build`.
