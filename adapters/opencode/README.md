# Phonic Voice for OpenCode Desktop

Talk to OpenCode. Phonic hears and speaks; OpenCode does the work.

## Layout

```
plugins/phonic-voice/
  docs/contract.md      module interfaces (source of truth)
  src/index.ts          server plugin: key, tokens, agent, settings (RPC)
  src/rpc.ts            typed RPC contract
  src/voice/protocol.ts wire types + constants
  src/voice/phonic.ts   Phonic WebSocket client
  src/voice/audio.ts    mic capture + gapless playback
  src/voice/bridge.ts   session prompt + speakable summary
  src/gui.tsx           desktop UI: command, pill, panel, settings
  src/gui/panel.tsx     call panel (captions, level, controls)
  src/gui/settings.tsx  settings page
  src/gui/state.ts      call state machine + glue
  src/gui/journal.ts    call journal (transcripts, endings)
  src/gui/memory.ts     saved facts, project scope, recent work
  src/gui/carryover.ts  last-call block, recall ordering, transcript roll
```

## Build

```sh
cd plugins/phonic-voice
npm install
npx tsc --noEmit
npx vite build          # emits dist/gui-experimental.cjs
node scripts/test-continuity.cjs   # call-continuity checks
```

The desktop app loads the GUI from the server's plugin list, so the plugin must be
registered in `~/.config/opencode/opencode.jsonc`:

```jsonc
"plugins": ["./plugins/phonic-voice"]
```

## Secrets

The API key lives in `~/.config/opencode/.phonic-key` (one line). Only the server
plugin reads it. The window gets short-lived session tokens.

## Test plan

1. Plugin loads: Settings -> Extensions -> Plugins shows it.
2. Command "Start voice call" appears (Ctrl+Shift+V).
3. Press it: mic permission, then a spoken greeting.
4. Say "what time is it" -> answer is spoken, captions appear.
5. Say "list the files in this folder" -> the request lands in the session,
   the answer comes back as a short spoken summary.
6. Mute, end, start again.
7. Pull the network: reconnect once, then a plain error.

## Rules

- No OpenAI, no xAI.
- `ask_opencode` input: 2000 characters max; longer asks the caller to shorten.
- Spoken replies are summaries, never code.
- Cost: $0.07/minute, meter visible during the call.
