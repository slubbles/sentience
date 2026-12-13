# Sentience

Sentience gives any coding agent a memory of the whole session, plus voice, screen and hands.

It keeps one append-only log per session. When you ask a question about the session, the whole log goes to `subq-savant-1.4` in one request, and the answer cites the log entries it used.

## What it is

- **Append-only session log.** Every turn, tool call, file read, screenshot note and decision is written as one line in `~/.sentience/sessions/<session-id>/log.jsonl`. Nothing is deleted or rewritten.
- **No vector database, no embeddings, no RAG.** There is no retrieval step. The whole log is rendered and sent to Savant in a single request.
- **Full-context recall with `subq-savant-1.4`** (up to 4M tokens of context). The answer comes back with entry citations like `[000002]` and the API's own `prompt_tokens` count.
- **Label-only curation with `subq-snap-1.3`** on `POST /v1/systemone` (the Decisions API). Snap labels each entry `important`, `routine` or `noise`. Important entries are shown in full, routine ones as a one-line summary, and noise as an id-only pointer. Labels only change how an entry is shown to Savant. The full text is always one `expand` call away. If Snap is unavailable, a rule table gives the same kind of label, and `sentience curate` reports how many entries were labelled by Snap and how many by rules.
- **A 16-tool MCP server** (`sentience mcp`) that any MCP-capable agent can connect to, including Hermes and OpenCode.
- **Local hands.** Browser hands drive real Chrome through playwright-core. Desktop hands (Windows only) click, type, press keys and focus windows. Both are gated by `~/.sentience/settings.json`.
- **OpenCode Gemini Live voice bridge.** The OpenCode voice plugin in [`adapters/opencode/`](adapters/opencode/) logs spoken turns to the Sentience session log and sends its voice tools through the Sentience core. The core runs on the plugin server, and the voice window talks to it over OpenCode's RPC channel, so the window bundle only loads the modules OpenCode shares.

## How it uses SubQ Savant

Savant does the long-context memory work; no other model stands in for it. Snap only decides labels. When you ask something that needs memory, the rendered log is sent to `subq-savant-1.4` on `POST /v1/chat/completions` in one request, with no chunking.

The last 20 entries are always shown in full. Older entries follow their labels. If a token budget is set and the log is too big, older full entries are shown as a summary or pointer instead of being dropped, so every entry is still present.

## Architecture

Three loops, kept separate:

```text
 YOU (voice + screen)
   | mic / screen share
   v
 +--------------------------+
 | Voice engine (per agent) |  hears, sees, talks (fast loop)
 +------------+-------------+
              | tool calls
      +-------+--------------+
      v                      v
 +-----------+      +---------------------------------------+
 | HANDS     |      | MEMORY CORE (this repo's MCP server)  |
 | real      |      |  log.jsonl   everything, forever      |
 | Chrome +  |      |  curator (Snap 1.3) -> labels only    |
 | desktop   |      |  Savant 1.4 <- the whole log          |
 +-----------+      +-------------------+-------------------+
                                        | recall()
                                        v
                              Hermes / OpenCode session
```

- **Fast loop:** the agent's own voice engine (Gemini Live in OpenCode, Hermes' configured voice in Hermes). This repo ships the tool declarations and dispatcher; each agent keeps its own audio loop.
- **Deep loop:** Savant, only when the question needs history. The whole log, one request.
- **Action loop:** browser or desktop hands, or a work order handed to the attached agent session.

There is no separate web UI by design. The agents are the front doors, and any MCP-capable agent can connect to the same core.

## Measured results (Dec 13, 2026)

All numbers below were measured on Dec 13, 2026 against the live SubQ API. Prompt token counts are the `prompt_tokens` values reported by the API.

**`subq-savant-1.4` recall over seeded long sessions**

| Prompt tokens | Log size | Time | Result |
| --- | --- | --- | --- |
| 603,532 | seeded demo session | 15.9 s (VPS) | Answered the retry-logic question, cited `[000002]` |
| 2,436,487 | seeded demo session | about 60 s | Answered with the exact citation |
| 3,918,573 | 4,991 entries, 13.3 MB log | 88.2 s | Zero errors, cited exact `[000002]` |

**`subq-snap-1.3` curation (`POST /v1/systemone`)**

- VPS: 5 of 5 entries labelled by Snap, 0 rule fallbacks, 11.1 s.
- Box: 4 of 4 entries labelled by Snap, about 6 to 7.5 s.

**Real git history ingest**

- `sentience ingest --git` loaded 25 real commits (about 71.5K estimated tokens) in 0.7 s.
- Savant then answered a question about that history in 5.7 s and cited commit `180e5a0` at `[000023]`.

**Tests**

- `npm test`: 69 of 69 tests pass.

## Quickstart

Requires Node 20+.

```bash
git clone https://github.com/slubbles/sentience
cd sentience
npm install
npm run build
```

Put your key in `~/.sentience/.env` as `SUBQ_API_KEY=...` (the CLI loads it), or export it in the environment. `.env.example` is a starting point. Real keys are never committed.

```bash
node dist/cli.js doctor              # check the key, the log path and the API
node dist/cli.js note "we chose X"   # write one entry to the session log
node dist/cli.js ask "what did we choose?"   # one Savant recall over the whole log
node dist/cli.js curate              # label unlabelled entries (Snap, rule fallback)
node dist/cli.js curate --force      # relabel every entry
node dist/cli.js mcp                 # run the MCP server agents connect to
node dist/cli.js init                # print the Hermes and OpenCode snippets
npm test                             # run the test suite
```

`SENTIENCE_HOME` changes where logs live (default `~/.sentience`). `SENTIENCE_SESSION` picks the session id (default `default`).

Logs live in `~/.sentience/sessions/<session-id>/log.jsonl` and settings in `~/.sentience/settings.json`. Nothing is written inside this repo, and `.sentience/` is gitignored.

## Demo

The two-minute demo: talk to the agent, have it open YouTube in real Chrome and search, interrupt it mid-work and change direction, then ask *"What did we decide about the retry logic before I interrupted you?"* Savant answers from the whole session with entry citations, and the token footer shows the full prompt size. Close: "No RAG, no chunking, no summarization. One context, the whole session."

You can run the memory half of that demo yourself:

```bash
node dist/cli.js rehearse          # seeded 30-minute log, decision at minute 2, checked locally, no API spend
node dist/cli.js rehearse --live   # same, plus one real Savant call graded on its citation
node dist/cli.js demo --seed       # plant the small demo session; prints the timed script and preflight
node dist/cli.js demo --seed --large         # same, but seeds a 500000 token session
node dist/cli.js demo --seed --tokens 1000000   # custom rendered token target
```

`--large` is short for `--tokens 500000`. `--tokens` also accepts `--tokens=N`, and it seeds even without `--seed`. Seeding only works on an empty session.

The record-ready runbook is in [`docs/demo-script.md`](docs/demo-script.md).

## Ingest real history

`ingest` loads real history (not generated filler) into a session log. Sources can be combined in one command, and entries go through the same append-only log as live turns.

```bash
node dist/cli.js ingest --git . --max-tokens 1000000      # real commit history, oldest first
node dist/cli.js ingest --git . --max-commits 200        # cap the number of commits
node dist/cli.js ingest --dir ~/notes                    # text, code, CSV, JSON and YAML files, split into chunks
node dist/cli.js ingest --transcripts ~/chat-export.jsonl
node dist/cli.js ingest --notion                         # needs NOTION_API_KEY or --notion-token
node dist/cli.js ingest --git . --dir ~/notes --session demo --max-tokens 500000
```

- `--dir` skips `.git`, `node_modules`, `dist`, `build` and similar folders, binary files, secret files (`.env*`, `*.pem`, `*.key`, any name containing `secret` or `credential`, `auth.json`), and symlinks that point outside the folder.
- `--max-tokens` stops cleanly once the estimated budget is reached.
- The summary reports entries added per source, estimated tokens added, and the estimated total prompt tokens now in the session.
- `--session` overrides `SENTIENCE_SESSION`.

## Plug it into your agent

Build the core first, then point your agent at the built server with an absolute path (the package is not published to npm yet).

**Hermes.** It keeps its own voice config; Sentience is one more MCP server:

```bash
hermes mcp add sentience -- node C:/path/to/sentience/dist/cli.js mcp
hermes mcp test sentience    # expect: Connected, 16 tools discovered
```

**OpenCode v2** (`~/.config/opencode/opencode.jsonc`). Server names live under `mcp.servers`:

```jsonc
"mcp": {
  "servers": {
    "sentience": {
      "type": "local",
      "command": ["node", "C:/path/to/sentience/dist/cli.js", "mcp"],
      "cwd": "C:/path/to/sentience"
    }
  }
}
```

### OpenCode voice plugin

The OpenCode voice plugin this project grew from lives in [`adapters/opencode/`](adapters/opencode/). Gemini Live (`gemini-4-live` by default) is the default engine; Phonic and Grok are optional behind the same engine seam. Hermes wiring notes are in [`adapters/hermes/README.md`](adapters/hermes/README.md).

Spoken turns in the plugin are logged to the Sentience session log, and the voice tools `note`, `ask`, `open_url`, `act` and `look` go through the Sentience core.

OpenCode's GUI loader only lets a window bundle use the modules the app shares. The Sentience core needs Node, so it runs on the plugin server ([`adapters/opencode/src/voice/sentience-host.ts`](adapters/opencode/src/voice/sentience-host.ts)), and the voice window reaches it through a `sentience` RPC ([`adapters/opencode/src/voice/sentience-client.ts`](adapters/opencode/src/voice/sentience-client.ts)). The built window bundle `dist/gui-experimental.cjs` does not import `playwright-core` or Node built-ins.

The plugin server finds the core in this order: `SENTIENCE_CORE_PATH`, then the checkout it sits in, then `~/sentience`. If no core can be loaded, the bridge stays disabled and the plugin runs as before.

## Hands and permissions

Browser hands drive real Chrome with playwright-core and a dedicated profile under `~/.sentience/chrome-profile`, so they never fight your open browser. Desktop hands (Windows only, in `src/hands/desktop.ts`) click, scroll, type, press keys and focus windows.

Both are gated by settings in `~/.sentience/settings.json`:

```json
{ "browserControl": "always", "desktopControl": "ask" }
```

Each control can be `ask`, `always` or `off`. The default is `ask`. Only `always` lets the hands act. `ask` and `off` refuse the action and print the one-line fix, because an `ask` cannot be answered in the middle of a voice turn.

## Tools

The MCP server exposes 16 tools:

- Memory: `recall`, `search_log`, `expand`, `session_info`, `log_turn`
- Browser hands: `open_url`, `click`, `type_text`, `press_key`, `screenshot`
- Desktop hands: `desktop_click`, `desktop_scroll`, `desktop_type`, `desktop_press_key`, `desktop_focus_window`, `desktop_screenshot`

The voice-facing declarations (`look`, `act`, `open_url`, `ask`, `note`) use the same core and hands behind the voice engine seam in `src/voice/`.

## Credits

Built on my earlier Phonic voice plugin for OpenCode (in `adapters/opencode/`), and on the MCP and Playwright SDKs.

## Status

Contest build. The deadline is Tue 2026-12-15 23:59 PT, which is Wed 2026-12-16 15:59 Manila time. The memory core and the browser hands work on Windows and Linux; only the desktop hands are Windows-only. Submission steps (demo, X post, entry form, freeze) are in [`docs/submission-checklist.md`](docs/submission-checklist.md).

## License

MIT
