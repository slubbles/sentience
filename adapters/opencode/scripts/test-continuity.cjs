/**
 * Phonic Voice — continuity tests.
 *
 * These run the real modules (bundled by esbuild), not a copy, against journal
 * fixtures. Run with: node scripts/test-continuity.cjs
 */
const { buildSync } = require("esbuild")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { pathToFileURL } = require("url")

const root = path.join(__dirname, "..")
const outdir = fs.mkdtempSync(path.join(os.tmpdir(), "phonic-continuity-"))

buildSync({
  entryPoints: [path.join(root, "src/gui/carryover.ts"), path.join(root, "src/gui/memory.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  outdir,
  logLevel: "silent",
})

let failures = 0
function check(name, fn) {
  try {
    fn()
    console.log("ok   " + name)
  } catch (error) {
    failures += 1
    console.log("FAIL " + name + "\n     " + (error && error.message ? error.message : error))
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function equal(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

function call(overrides) {
  return {
    id: overrides.id || "c1",
    sessionID: overrides.sessionID || "ses-a",
    startedAt: overrides.startedAt || 1_700_000_000_000,
    endedAt: overrides.endedAt || 1_700_000_600_000,
    ending: overrides.ending || "hung-up",
    turns: overrides.turns || [],
    tools: overrides.tools || [],
    ...(overrides.sessionDir ? { sessionDir: overrides.sessionDir } : {}),
  }
}

async function main() {
  const carry = await import(pathToFileURL(path.join(outdir, "carryover.js")).href)
  const memory = await import(pathToFileURL(path.join(outdir, "memory.js")).href)

  const base = 1_700_000_000_000
  const turns = (prefix, n, role = "user") =>
    Array.from({ length: n }, (_, i) => ({ role, text: `${prefix} line ${i + 1}`, at: base + i * 1000 }))

  check("slug is the last folder segment, lowercased", () => {
    equal(carry.slugOf("C:\\work\\demo\\Acme Remotion"), "acme-remotion", "slug")
    equal(carry.slugOf(""), "voice-call", "empty slug")
  })

  check("same-session call wins over a newer other-session call", () => {
    const calls = [
      call({ id: "newer-other", sessionID: "ses-b", startedAt: base + 5000, turns: turns("other", 2) }),
      call({ id: "mine", sessionID: "ses-a", startedAt: base, turns: turns("mine", 2) }),
    ]
    equal(carry.carryoverCall(calls, "ses-a")?.id, "mine", "picked call")
  })

  check("falls back to the newest call in the same project folder", () => {
    const calls = [
      call({ id: "other-project", sessionID: "ses-x", sessionDir: "C:\\work\\alpha", startedAt: base + 9000 }),
      call({ id: "same-project", sessionID: "ses-y", sessionDir: "C:\\work\\Beta\\", startedAt: base }),
    ]
    equal(carry.carryoverCall(calls, "ses-a", "c:\\work\\beta")?.id, "same-project", "folder fallback")
  })

  check("no carry-over without history", () => {
    equal(carry.carryoverPrompt([], { sessionID: "ses-a" }), "", "empty")
  })

  check("a cut-off call is labelled as cut off", () => {
    const text = carry.carryoverPrompt(
      [call({ ending: "disconnected", turns: turns("hello", 3) })],
      { sessionID: "ses-a", sessionDir: "C:\\work\\beta", sessionTitle: "Beta" },
    )
    assert(text.includes("cut off"), "missing cut-off wording")
    assert(text.includes("[Developer] \"hello line 1\""), "missing developer turn")
  })

  check("only the newest ten turns are carried, oldest first", () => {
    const many = turns("t", 14)
    const text = carry.carryoverPrompt([call({ turns: many })], { sessionID: "ses-a" })
    assert(text.includes("t line 5"), "oldest kept turn missing")
    assert(!text.includes("t line 4"), "a turn older than the last ten leaked in")
    assert(text.indexOf("t line 5") < text.indexOf("t line 14"), "turns out of order")
  })

  check("the block is capped", () => {
    const long = Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      text: "word ".repeat(200),
      at: base + i,
    }))
    const text = carry.carryoverPrompt([call({ turns: long })], { sessionID: "ses-a" })
    assert(text.length <= carry.CARRYOVER_MAX_CHARS, `block too long: ${text.length}`)
  })

  check("tools used near the end are mentioned", () => {
    const text = carry.carryoverPrompt(
      [
        call({
          turns: turns("x", 3),
          tools: [
            { name: "run_command", text: "", at: base + 595_000 },
            { name: "look", text: "", at: base + 599_000 },
          ],
        }),
      ],
      { sessionID: "ses-a" },
    )
    assert(text.includes("Tools used near the end: run_command, look"), "tools missing")
  })

  check("recall with an empty query returns the newest lines, chronological", () => {
    const oldCall = call({ id: "old", startedAt: base - 100_000, turns: turns("old", 20) })
    const newCall = call({ id: "new", startedAt: base, turns: turns("new", 5) })
    // newest-first, as the journal stores it
    const matches = carry.recallLines([newCall, oldCall], "", 12)
    equal(matches.length, 12, "match count")
    equal(matches[matches.length - 1].text, "new line 5", "last match")
    assert(!matches.some((match) => match.text === "old line 1"), "the oldest line was returned")
    assert(matches[0].text.startsWith("old line"), "the tail should start in the older call")
    assert(matches.findIndex((match) => match.text === "new line 1") > 0, "new call out of order")
  })

  check("recall with a query finds the newest matches, chronological", () => {
    const oldCall = call({ id: "old", startedAt: base - 100_000, turns: turns("needle", 2) })
    const newCall = call({ id: "new", startedAt: base, turns: turns("needle", 2) })
    const matches = carry.recallLines([newCall, oldCall], "needle", 3)
    equal(matches.length, 3, "match count")
    equal(matches[2].text, "needle line 2", "newest match last")
    assert(matches[1].text.includes("line 1"), "middle match")
  })

  check("the transcript roll is readable markdown", () => {
    const markdown = carry.transcriptRollMarkdown(
      [call({ turns: turns("hi", 2), tools: [{ name: "read_file", text: "", at: base }] })],
      "beta",
      base,
    )
    assert(markdown.startsWith("# Voice call transcript — beta"), "header")
    assert(markdown.includes("**Developer:** hi line 1"), "turn line")
    assert(markdown.includes("_Tools: read_file_"), "tools line")
    assert(markdown.includes("hung up normally"), "ending")
  })

  check("recent work falls back to the same project folder", () => {
    const calls = [
      call({ id: "other", sessionID: "ses-x", sessionDir: "C:\\work\\alpha", startedAt: base + 9000, turns: turns("alpha", 2) }),
      call({ id: "beta", sessionID: "ses-y", sessionDir: "C:\\work\\beta", startedAt: base, turns: turns("beta", 2) }),
    ]
    const text = memory.recentWorkPrompt(calls, "ses-a", 3, "C:\\work\\beta")
    assert(text.includes("beta line 1"), "folder fallback missing")
    assert(!text.includes("alpha"), "wrong project leaked in")
  })

  fs.rmSync(outdir, { recursive: true, force: true })

  if (failures > 0) {
    console.log(`\n${failures} failed`)
    process.exit(1)
  }
  console.log("\nall continuity checks passed")
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
