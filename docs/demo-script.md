# Demo recording runbook (milestones 14-15)

Everything except the recording itself is scripted. The full voiced demo
still needs a human at a microphone - this runbook makes that one take.

Spoken turns in the OpenCode voice plugin are logged to the Sentience
session log automatically, and the voice tools `note`, `ask`, `open_url`,
`act` and `look` go through the Sentience core, so the take exercises the
wired bridge, not a separate plugin.

## Preflight (no API spend)

```bash
npm run build
node dist/cli.js demo --seed   # plants the 30-min session, prints the script, checks readiness
node dist/cli.js demo --seed --large   # plants a 500000 token session instead, for a high context demo
node dist/cli.js doctor        # key set, log path, API reachable
node dist/cli.js rehearse      # offline: minute-2 decision survives in the rendered log
```

`demo --seed` must end with no `BLOCKER:` lines:

- `SUBQ_API_KEY` set (in `~/.sentience/.env` or the server's environment).
- `"browserControl": "always"` in `~/.sentience/settings.json` - the
  YouTube beat cannot ask permission mid-voice-turn.
- Re-seed between takes: delete the demo session folder printed by
  `demo --seed` (default `~/.sentience/sessions/demo`), then re-run.

## The two minutes (`sentience demo` prints the same script)

| Time | Say / do |
|---|---|
| 0:00 | "I can talk to my coding agent. It sees my screen. And it never forgets." Agent open, voice on. |
| 0:10 | "One MCP entry, and the agent has a memory that never forgets." Show `sentience doctor`. |
| 0:20 | "Open YouTube and search lo-fi beats." Browser hands in real Chrome. |
| 0:35 | "Read the auth code in this repo and tell me what's wrong." Agent reads; interrupt it mid-work. |
| 1:05 | "What did we decide about the retry logic before I interrupted you?" Savant answers from the seeded session with the `[NNNNNN]` citation and the `[N prompt tokens \| ...]` footer as proof. |
| 1:35 | "Fix it and run the tests." Hand off to the attached agent session. |
| 1:55 | "No RAG, no chunking, no summarization. One context, the whole session." Close on the repo. |

## If the live memory beat misbehaves on camera

- Fallback proof that already passed live once:
  `node dist/cli.js rehearse --live` (one Savant call; graded on the
  citation). Cut to that output instead of re-asking live.
- A slow Savant answer is normal (it always reasons); keep the voice
  filler line going, or trim the pause in the edit.
- Never improvise a different question: the seeded decision is the
  retry limit in entry `000005`, and the scripted question is the one
  `rehearse --live` was graded on.
