# Grok voice engine: tests

Tests for the third engine ("grok", xAI realtime speech-to-speech with push-to-talk) of the `phonic-voice`
OpenCode plugin. Everything here runs on Node 22 with no network and no key, except the live smoke.
The live plugin install is never touched.

```
tests/
  test-grok-engine.cjs          58 unit tests (11 groups) against a fake xAI realtime server
  scripts/test-grok-harness.cjs one live smoke (--live), a dry run, and --selftest (fake server)
  live-grok-smoke.cjs           alias of the harness (INTERFACE.md's name for it)
  lib/fake-xai.cjs              in-process fake of wss://api.x.ai/v1/realtime
  lib/lib-grok-test.cjs         engine loader (esbuild), tool list, check runner
  lib/mock-grok-engine.cjs      reference engine written from INTERFACE.md (validates the tests)
  results-real.json             last run against the real grok.ts
  results-mock.json             last run against the reference mock
```

## Run

```sh
# from anywhere; esbuild is found in the plugin's node_modules
node tests/test-grok-engine.cjs                  # real grok.ts if it exists, else the mock
node tests/test-grok-engine.cjs --group ptt      # one group: session ptt output tools barge-in vad say greeting rejoin failure secrets
node tests/test-grok-engine.cjs --json out.json  # machine-readable rows
GROK_ENGINE=mock node tests/test-grok-engine.cjs # force the reference mock
GROK_ENGINE=real node tests/test-grok-engine.cjs # fail instead of falling back to the mock
GROK_PLUGIN_DIR=C:\path\to\phonic-voice node tests\test-grok-engine.cjs   # plugin root (folder with src/gui/state.ts)
```

Plugin root lookup: `$GROK_PLUGIN_DIR`, then `../work`, `../base`, `..` relative to `tests/`.
`esbuild` is resolved from `require("esbuild")` or `<root>/node_modules/esbuild`.
On the dev machine: copy `tests/` into `plugins/phonic-voice/tests/` (or anywhere) and set `GROK_PLUGIN_DIR`.

Output tags: `ok` = passed against the real `src/voice/grok.ts`; `mock` = passed only against the reference
mock (the real engine is still pending); `FAIL`; `skip` (with the reason). Exit code 1 on any FAIL.

```sh
node tests/scripts/test-grok-harness.cjs                 # dry run: bundle + prerequisites, no network, no spend
node tests/scripts/test-grok-harness.cjs --selftest      # whole smoke against the fake server; proves the harness works
XAI_API_KEY=... node tests/scripts/test-grok-harness.cjs --live [--out report.json] [--vad]
```

`--live` costs a few cents (xAI lists about $0.08 per minute of speech-to-speech; the run is under 2 minutes with a
110 s watchdog). It needs Node 22's global `WebSocket`, which accepts the `xai-client-secret.<token>` subprotocol.
Do not run it without the owner's OK for the spend.

## What the live smoke does

1. Key from `XAI_API_KEY` only (no `opencode auth export`, no file). Missing: prints
   `No xAI API key is set...` and exits 2 before any network call.
2. `POST https://api.x.ai/v1/realtime/client_secrets` with `{expires_after:{seconds:300}}` for an ephemeral token.
3. Starts the real `grok.ts` with the real 31 tools (push-to-talk mode; text turns need no microphone).
4. Turn 1, `say("Say hello in one short sentence.")`: records setup ms (start to live), time to first audio, reply text.
5. Turn 2, a `read_file` tool turn with a fixture result after 400 ms: passes only if `read_file` was called, no audio
   chunk arrived while that blocking tool ran, and the spoken reply refers to the fixture.
6. Writes a JSON report (default `tests/grok-harness-report.json`) with setupMs, tokenMintMs, turn timings, the engine's
   `[phonic-voice] grok ...` log lines. Exit 0 = pass.

Redaction: `redact()` removes the key, every minted token, `xai-...` strings, `Bearer ...` and
`xai-client-secret.<token>` from everything printed or written, including the engine's own log lines. The unit suite
also runs the harness with no key to check the error text and that nothing is dialled.

## What each test group checks

| group | what |
|---|---|
| session | `session.update` (ptt: `turn_detection: null`; vad: `server_vad`; voice; instructions; `audio.input/output.format` PCM 16000/24000; `audio.input.transcription.model = grok-transcribe`; `resumption.enabled`; 31 flat `{type:"function", name, description, parameters}` tools, no `strict`), URL `wss://api.x.ai/v1/realtime?model=grok-voice-latest`, subprotocol `xai-client-secret.<token>`, token never in the URL, `live` only after `session.updated`, no `endTurn` on the handle |
| ptt | press -> `clear` -> `append`s -> release -> `commit` -> `response.create`; bytes in order and complete; batching about 100 ms; nothing appended when not held; under 100 ms: no commit/response.create |
| output | `response.output_audio.delta` to onAudio untouched; activity speaking/quiet; transcripts (user `updated` cumulative, assistant delta/done); `replyId` |
| tools | round trip (`function_call_output` string, then one `response.create` after `response.done`); both orderings; 2 parallel calls; call_id dedupe; per-tool timeout (1 s tool vs 3 s tool); clamp to 1 s; thrown tool; bad JSON args; blocking tools make the engine silent and delay `announce`; ask_opencode/spawn_task ack + WHEN_IDLE delivery (held while speaking and while PTT is held); SILENT tools never speak |
| barge-in | press while speaking: `response.cancel`, activity `user`, `clear`, stale deltas dropped, next response plays; thinking-state cancel; no cancel when idle; `bargeIn()` once; late call of a cancelled response answered; blocking result landing during a held key does not speak until release; server_vad `speech_started`/`speech_stopped` |
| vad | continuous batched mic stream, no client commit, `mute` |
| say | `say`, `note`, `announce` (force_message, held while busy or while PTT held) |
| greeting | once, `force_message`, no `response.create`; none on resume |
| rejoin | drop -> reconnecting -> new socket with `&conversation_id=` and a fresh token, `session.update`, recap as context only, no second greeting; `end()` stops redialling |
| failure | 1008 / "unauthorized" -> `grok_auth`, no rejoin; pre-live close -> `grok_connect`; server `error` event logged, call survives; empty token |
| secrets | scorecard log wording; no secret in any log/event/frame/URL for the whole run; static scan of `grok.ts` log calls; server half (`index.ts`) error text and RPCs; harness with no key |

## Events used (and which are not on xAI's page)

From https://docs.x.ai/developers/model-capabilities/audio/speech-to-speech (saved copy: `../docs/speech-to-speech.md`) and the
add-voice skill: `session.update`, `session.updated`, `conversation.created`, `conversation.item.create`
(`message`, `function_call_output`, `force_message`), `response.create`, `response.created`, `response.done`,
`response.output_audio.delta`, `response.output_audio_transcript.delta`/`.done`, `response.function_call_arguments.done`,
`input_audio_buffer.append`/`commit`/`clear`/`committed`/`speech_started`, `conversation.item.input_audio_transcription.updated`, `error`.

Not on the page (OpenAI-compatible or from INTERFACE.md); the tests assume them and the fake server mirrors them:
`response.cancel` (client), `input_audio_buffer.speech_stopped`, `conversation.item.input_audio_transcription.completed`,
`session.created`. If the live smoke or a live call shows xAI rejecting `response.cancel`, barge-in needs another route
(for example `input_audio_buffer.clear` plus dropping audio locally) and the barge-in tests change with it.

## What the engine owner / integrator must wire

- `src/voice/grok.ts` exporting `startGrok` and `GROK_WS_URL` exactly as in `INTERFACE.md`; no `endTurn` on the handle.
- The tool list must still come from `inlineTools()` in `src/gui/state.ts` (the tests evaluate it from source, 31 tools).
- Server half in `src/index.ts`: `readXaiKey()` with the exact text
  `No xAI API key is set. Set XAI_API_KEY, or add one with \`opencode auth login\` for xAI.`, RPCs `grokToken` and `grokReady`.
  The static test skips until `readXaiKey` exists. The key must never reach a log line or the window.
- Log lines (the scorecard parses them): `[phonic-voice] grok engine: ...`, `setup complete in N ms`, `tool_call NAME`,
  `time to first audio N ms after the caller's last words`, `rejoin start after close CODE attempt N`, `rejoin done in N ms`,
  `call ended after N ms with N rejoins`. Add `grok` to `call-scorecard.cjs` (it only recognises `phonic|gemini` in
  `^engine: (phonic|gemini)`), and add a grok line to `check-default-engine.cjs` if it should assert the default.
- Run, in order: this unit suite (real engine), `tsc --noEmit`, vite build, `check-phonic-unchanged.cjs`
  (phonic.ts, protocol.ts, bridge.ts byte-identical), then, with the owner's OK for the spend, `--live`.

## Not covered (needs a live call or a human)

- Real audio quality, echo, and whether `response.cancel` is accepted by xAI.
- The 10-rejoin cap and the 30 s cap on held narration (too slow to run by default).
- PTT button and key handling in the window (`ui/` worker), Space-bar focus rules, `pointerleave` release.
- Real time to first audio / rejoin time: the live smoke prints them for one call; use `call-scorecard.cjs` on real logs for p50/p90.
