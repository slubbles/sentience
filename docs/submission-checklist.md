# Submission checklist (milestones 15, 17, 18, 19) - human steps, in order

Everything automatable is done (core, voice tools, hands, rehearsal, demo
preflight, README). What remains needs a human: a microphone, an X account,
and the entry form. Work this list top to bottom.

**Deadline:** Tue 2026-12-15 23:59 PT = Wed 2026-12-16 15:59 Asia/Manila.

## 1. Record the demo (milestone 15)

Follow [`demo-script.md`](demo-script.md). One command preps it:

```bash
npm run build
node dist/cli.js demo --seed   # must end with no BLOCKER lines
```

- `"browserControl": "always"` in `~/.sentience/settings.json` before the
  YouTube beat (the preflight BLOCKER tells you exactly this).
- The OpenCode voice plugin logs spoken turns to the Sentience session log
  automatically and routes `note`, `ask`, `open_url`, `act` and `look`
  through the core, so record with that plugin wired in.
- Upload/cut to ~2 minutes. Demo link: `[DEMO VIDEO LINK]`

## 2. Post on X (milestone 17)

Paste [`x-post-draft.md`](x-post-draft.md), replace `[DEMO VIDEO LINK]`,
post. The draft already carries the repo link, `@subquadratic`, and
`#BuiltWithSavant #contest`. Post URL: `[X POST LINK]`

## 3. Entry form (milestone 18)

Fill from the contest page (link not recorded in this repo - take it from
the competition announcement):

- [ ] Name: `[FULL NAME]`
- [ ] Email: `[EMAIL]`
- [ ] X handle: `[X HANDLE]`
- [ ] Country: Philippines
- [ ] X post link: `[X POST LINK]` (from step 2)
- [ ] Repo link: https://github.com/slubbles/sentience
- [ ] Demo link: `[DEMO VIDEO LINK]` (from step 1, if the form asks)
- [ ] 18+ confirmed

## 4. Freeze (milestone 19) and after

- [ ] No new features after the X post; fixes only.
- [ ] Repo stays public until winners are announced (week of Dec 21).
- [ ] If selected: W-8BEN (TIN pending), release, eligibility statement -
      reply within 5 days (see the plan's contest frame).

No personal data belongs in this repo: keep the bracketed values only in
the form itself.
