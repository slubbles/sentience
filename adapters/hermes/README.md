# Sentience in Hermes

Hermes keeps its own voice config (Grok Voice / GPT Live). Sentience is just
one more MCP server to it - the shared memory core plus the browser/desktop
hands. Nothing here changes Hermes itself.

## Wire it

Build the core first, then point Hermes at the built server with an absolute
path (the repo is not published to npm yet):

```bash
npm install && npm run build
hermes mcp add sentience -- node C:/path/to/sentience/dist/cli.js mcp
hermes mcp test sentience    # expect: Connected, 16 tools discovered
```

`SUBQ_API_KEY` must reach the server process: put it in `~/.sentience/.env`
(the CLI loads it) or in the environment Hermes launches with. Session logs
live in `~/.sentience/sessions/` - never inside the repo.

## Verify memory

Ask Hermes to use the tool, e.g.:

> Call the sentience `recall` tool with the question "What did we decide
> about browser control?" and quote its answer.

A working setup answers from the session log with entry citations like
`[000001]` and a `[N prompt tokens | ...]` footer. `search_log` and
`expand` work without an API key; only `recall` spends a Savant request.

## Tools exposed

Memory: `recall`, `search_log`, `expand`, `session_info`, `log_turn`.
Browser hands (real Chrome, permission-gated): `open_url`, `click`,
`type_text`, `press_key`, `screenshot`.
Desktop hands (Windows): `desktop_click`, `desktop_scroll`, `desktop_type`,
`desktop_press_key`, `desktop_focus_window`, `desktop_screenshot`.
