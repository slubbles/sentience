# Sentience

Voice, eyes and hands for any coding agent - with a memory that never forgets.

You talk to your agent. It can see your screen, act on your machine, and answer from the entire session - not a summary of it.

## How it uses SubQ Savant

Every session is written to one append-only log: your words, the agent's replies, tool calls, file reads, screenshots, decisions. Nothing is deleted or summarized away on disk. When you ask something that needs memory, the whole log is sent to `subq-savant-1.4` in **one request** - no chunking, no embeddings, no retrieval pipeline - and the answer comes back with citations to the entries it used. A small decision model (`subq-snap-1.3`) labels new entries so Savant sees signal first, but raw entries always stay available.

## Run it

```bash
npm install
npm run build

node dist/cli.js doctor              # check the key and the log
node dist/cli.js note "we chose X"   # write to the session log
node dist/cli.js ask "what did we choose?"
node dist/cli.js mcp                 # the MCP server agents connect to
node dist/cli.js init                # print the Hermes / OpenCode snippets
```

Settings (permissions) live in `~/.sentience/settings.json`, session logs in
`~/.sentience/sessions/`. Nothing is written inside this repo.

## Credits

Built on my earlier Phonic voice plugin for OpenCode, and on the MCP and
Playwright SDKs.

## Status

Early build. Windows first.

## License

MIT
