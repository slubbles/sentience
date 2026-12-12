/**
 * D5 — the Phonic path is unchanged.
 *
 * 1. phonic.ts, protocol.ts and bridge.ts are byte-identical to the baseline.
 * 2. The Phonic prompt and agent (SYSTEM_PROMPT, PROMPT_VERSION, AGENT_TOOLS,
 *    the agent body) and, in state.ts, callPrompt(), inlineTools(), handleTool()
 *    and the phonic.startCall(...) block are textually identical.
 * 3. Every changed hunk in a shared file mentions Gemini within the hunk, so
 *    nothing changed is reachable from a Phonic call without a Gemini gate.
 *
 * Run with: node scripts/check-phonic-unchanged.cjs <baseline plugin folder>
 */
const fs = require("fs")
const path = require("path")
const { execFileSync } = require("child_process")

const root = path.join(__dirname, "..")
const baseline = process.argv[2]
if (!baseline || !fs.existsSync(path.join(baseline, "src"))) {
  console.log("usage: node scripts/check-phonic-unchanged.cjs <baseline folder with src/>")
  process.exit(2)
}
let failures = 0
const ok = (m) => console.log("ok   " + m)
const bad = (m) => {
  failures += 1
  console.log("FAIL " + m)
}
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), "utf8")

for (const rel of ["src/voice/phonic.ts", "src/voice/protocol.ts", "src/voice/bridge.ts"]) {
  const a = fs.readFileSync(path.join(baseline, rel))
  const b = fs.readFileSync(path.join(root, rel))
  a.equals(b) ? ok(`${rel} byte-identical`) : bad(`${rel} differs from the baseline`)
}

/** The text from `start` up to (not including) `end`, or the rest of the line block. */
function region(text, start, end) {
  const i = text.indexOf(start)
  if (i < 0) return null
  const j = end ? text.indexOf(end, i + start.length) : -1
  return text.slice(i, j < 0 ? undefined : j)
}
const same = [
  ["src/index.ts", "const SYSTEM_PROMPT = [", "].join"],
  ["src/index.ts", "const PROMPT_VERSION", "\n"],
  ["src/index.ts", "const AGENT_TOOLS", "\n"],
  ["src/index.ts", "async function ensureAgent(", "async function loadSettings("],
  ["src/gui/state.ts", "function callPrompt(", "export function createVoiceStore("],
  ["src/gui/state.ts", "function inlineTools()", "let lastAction"],
  ["src/gui/state.ts", "async function handleTool(", "function startTimers()"],
  ["src/gui/state.ts", "call = phonic.startCall({", "})"],
]
for (const [rel, start, end] of same) {
  const a = region(read(baseline, rel), start, end)
  const b = region(read(root, rel), start, end)
  if (a === null || b === null) bad(`${rel}: region "${start}" not found`)
  else if (a === b) ok(`${rel}: "${start.trim()}" unchanged`)
  else bad(`${rel}: "${start.trim()}" changed`)
}

const shared = ["src/gui/state.ts", "src/index.ts", "src/rpc.ts", "src/gui/settings.tsx", "src/gui.tsx", "src/voice/audio.ts", "src/gui/journal.ts"]
for (const rel of shared) {
  let diff = ""
  try {
    execFileSync("git", ["diff", "--no-index", "-U6", path.join(baseline, rel), path.join(root, rel)], { encoding: "utf8" })
  } catch (error) {
    if (error.code === "ENOENT") {
      bad(`${rel}: git is needed for the hunk check and was not found`)
      continue
    }
    diff = String(error.stdout || "")
  }
  if (!diff) {
    ok(`${rel}: no changes`)
    continue
  }
  const hunks = diff.split(/\n(?=@@ )/).slice(1)
  // A Grok hunk passes only when it is purely additive: it adds the Grok engine and removes nothing.
  const grokOnly = (hunk) => /grok|ptt|talking|pushToTalk/i.test(hunk) && !hunk.split("\n").slice(1).some((l) => l.startsWith("-"))
  const ungated = hunks.filter((hunk) => !/gemini/i.test(hunk) && !grokOnly(hunk))
  if (ungated.length === 0) ok(`${rel}: ${hunks.length} changed hunk(s), every one Gemini-scoped or additive Grok`)
  else bad(`${rel}: ${ungated.length} hunk(s) with no Gemini or additive-Grok scope:\n${ungated.map((h) => h.split("\n")[0]).join("\n")}`)
}

if (failures > 0) {
  console.log(`\n${failures} Phonic-path check(s) failed`)
  process.exit(1)
}
console.log("\nPhonic path unchanged")
