# Sentience

Voice, eyes and hands for any coding agent - with a memory that never forgets.

You talk to your agent. It can see your screen, act on your machine, and answer from the entire session - not a summary of it.

## How it uses SubQ Savant

Every session is written to one append-only log: your words, the agent's replies, tool calls, file reads, screenshots, decisions. Nothing is deleted or summarized away on disk. When you ask something that needs memory, the whole log is sent to `subq-savant-1.4` in **one request** - no chunking, no embeddings, no retrieval pipeline - and the answer comes back with citations to the entries it used, plus the API's own `prompt_tokens` count.

Savant does the project's core long-context work; no other model stands in for it. A small decision model (`subq-snap-1.3`) labels new entries (`important` / `routine` / `noise`) so Savant sees signal first: important entries render in full, routine ones as a one-line summary, noise as an id-only pointer. Labels never delete or rewrite anything - the raw entry is always one `expand` call away, verbatim. If Snap is unavailable, a rule table produces the same labels.

## Architecture

Three loops, deliberately separated:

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

- **Fast loop:** the agent's own voice engine (Gemini Live in OpenCode, Hermes' configured voice in Hermes). Spoken turns in the OpenCode plugin are logged to the Sentience session log automatically, and its voice tools (`note`, `ask`, `open_url`, `act`, `look`) go through the Sentience core. This repo's core ships the tool declarations and dispatcher; each agent keeps its own socket/audio loop.
- **Deep loop:** Savant, only when the question needs history - the whole log, one request.
- **Action loop:** browser/desktop hands, or a delegated work order to the attached agent session.

There is no separate web UI by design: the agents themselves are the front doors, and any MCP-capable agent can connect to the same core.

## Demo

The two-minute demo script: talk to the agent, have it open YouTube in real Chrome and search, interrupt it mid-work and change direction, then ask *"What did we decide about the retry logic before I interrupted you?"* - Savant answers from the whole session with entry citations while the token footer shows the full prompt size. Close: "No RAG, no chunking, no summarization. One context, the whole session."

You can run the memory half of that demo yourself, offline or against the live API:

```bash
node dist/cli.js rehearse          # seeded 30-minute log, decision at minute 2, checked locally - no API spend
node dist/cli.js rehearse --live   # same, plus one real Savant call graded on its citation
node dist/cli.js demo --seed       # plant that session for recording; prints the timed script + preflight
node dist/cli.js demo --seed --large   # same, but seeds a 500000 token session for a long context demo
node dist/cli.js demo --seed --tokens 1000000   # custom rendered token target (1000000 or more works)
```

The record-ready runbook is in [`docs/demo-script.md`](docs/demo-script.md).

## Run it

Requires Node 20+.

```bash
npm install
npm run build

node dist/cli.js doctor              # check the key, the log and the API
node dist/cli.js note "we chose X"   # write to the session log
node dist/cli.js ask "what did we choose?"
node dist/cli.js curate              # label unlabelled entries
node dist/cli.js mcp                 # the MCP server agents connect to
node dist/cli.js init                # print the Hermes / OpenCode snippets
```

`SUBQ_API_KEY` must reach the server process: put it in `~/.sentience/.env`
(the CLI loads it) or in the environment the agent launches the server with.
Copy `.env.example` as a starting point; real keys are never committed.

## Ingest real history

Load millions of real tokens (not synthetic filler) into a session log with
`ingest`. Sources can be combined in one command; entries go through the
same append-only log as live turns.

```bash
node dist/cli.js ingest --git . --max-tokens 1000000      # real commit history, oldest first
node dist/cli.js ingest --git . --max-commits 200        # cap the number of commits
node dist/cli.js ingest --dir ~/notes                    # text/code/CSV/JSON/YAML files, chunked
node dist/cli.js ingest --transcripts ~/chat-export.jsonl
node dist/cli.js ingest --notion                         # needs NOTION_API_KEY or --notion-token
node dist/cli.js ingest --git . --dir ~/notes --session demo --max-tokens 500000
```

`--dir` strictly skips `.git`, `node_modules`, `dist`, `build` and similar
junk dirs, binary files, and secret files (`.env*`, `*.pem`, `*.key`,
any name containing `secret` or `credential`, `auth.json`), plus symlinks
escaping the folder. `--max-tokens` stops cleanly once the estimated budget
is reached, and the summary reports entries added per source, estimated
tokens added, and the estimated total prompt tokens now in the session.
`--session` overrides `SENTIENCE_SESSION`; otherwise the default session
used by the other commands applies.

Logs live in `~/.sentience/sessions/<session-id>/log.jsonl` and settings in
`~/.sentience/settings.json`. Nothing is written inside this repo, and
`.sentience/` is gitignored everywhere.

## Plug it into your agent

Build the core first, then point your agent at the built server with an
absolute path (the package is not published to npm yet).

**Hermes** - it keeps its own voice config; Sentience is one more MCP server:

```bash
hermes mcp add sentience -- node C:/path/to/sentience/dist/cli.js mcp
hermes mcp test sentience    # expect: Connected, 16 tools discovered
```

**OpenCode v2** (`~/.config/opencode/opencode.jsonc`) - server names live
under `mcp.servers`:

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

The OpenCode voice plugin this project grew from lives in
[`adapters/opencode/`](adapters/opencode/) (Gemini Live default, Phonic/Grok
optional behind the same engine seam); Hermes wiring notes are in
[`adapters/hermes/README.md`](adapters/hermes/README.md). Spoken turns in
that plugin are now logged to the Sentience session log automatically, and
the voice tools `note`, `ask`, `open_url`, `act` and `look` go through the
Sentience core. If the adapter is copied outside this repo, set
`SENTIENCE_CORE_PATH` to a Sentience checkout or its `dist` folder so the
bridge can load the core from there; without a loadable core the bridge
stays disabled and the plugin runs as before. The live plugin
install in `~/.config/opencode/plugins/phonic-voice` is never modified - the
repo copy is the one that changes.

## Hands and permissions

Browser hands drive real Chrome (playwright-core, a dedicated profile under
`~/.sentience/chrome-profile` so they never fight your open browser).
Desktop hands (Windows only, isolated in `src/hands/desktop.ts`) click, type,
press keys and focus windows.

Both are gated by remembered settings in `~/.sentience/settings.json`:

```json
{ "browserControl": "always", "desktopControl": "ask" }
```

`ask` / `off` refuse the action with the one-line fix (an `ask` cannot be
answered mid-voice-turn, so it refuses rather than hanging); set a control to
`"always"` to let it act.

## Tools

The MCP server exposes 16 tools: memory (`recall`, `search_log`, `expand`,
`session_info`, `log_turn`), browser hands (`open_url`, `click`, `type_text`,
`press_key`, `screenshot`) and desktop hands (`desktop_click`,
`desktop_scroll`, `desktop_type`, `desktop_press_key`, `desktop_focus_window`,
`desktop_screenshot`). The voice-facing declarations (`look`, `act`,
`open_url`, `ask`, `note`) are the same core and hands behind the voice
engine seam in `src/voice/`.

## Credits

Built on my earlier Phonic voice plugin for OpenCode (in `adapters/opencode/`),
and on the MCP and Playwright SDKs.

## Status

Contest build on the Dec 15 deadline. Windows first: the memory core and the
browser hands are cross-platform; only the desktop hands are Windows-only.
Submission steps (demo, X post, entry form, freeze) are sequenced in
[`docs/submission-checklist.md`](docs/submission-checklist.md).

## License

MIT
