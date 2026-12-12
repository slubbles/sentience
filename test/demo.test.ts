import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { SessionLog } from "../src/core/log.js"
import { checkDemoReadiness, formatDemoScript, seedDemoSession } from "../src/core/demo.js"
import { REHEARSAL_DECISION } from "../src/core/rehearsal.js"

const ready = {
  apiKey: "test-key",
  settings: { browserControl: "always" as const, desktopControl: "always" as const },
  settingsPath: "settings.json",
  sessionEntries: 67,
}

test("readiness: a fully set-up recording passes with no issues or warnings", () => {
  const result = checkDemoReadiness(ready)
  assert.equal(result.ok, true)
  assert.deepEqual(result.issues, [])
  assert.deepEqual(result.warnings, [])
})

test("readiness: missing key and unapproved browser hands block the recording", () => {
  const result = checkDemoReadiness({
    ...ready,
    apiKey: undefined,
    settings: { browserControl: "ask", desktopControl: "off" },
    sessionEntries: 0,
  })
  assert.equal(result.ok, false)
  assert.equal(result.issues.length, 2)
  assert.match(result.issues[0], /SUBQ_API_KEY is missing/)
  assert.match(result.issues[1], /browserControl is "ask"/)
  // Desktop hands and an unseeded session warn; they do not block.
  assert.equal(result.warnings.length, 2)
  assert.match(result.warnings[0], /desktopControl is "off"/)
  assert.match(result.warnings[1], /demo --seed/)
})

test("script: the memory beat asks about the interruption and cites one request, no web page", () => {
  const script = formatDemoScript()
  assert.match(script, /What did we decide about the retry logic before I interrupted you\?/)
  assert.match(script, /Savant answers/)
  assert.match(script, /No RAG, no chunking/)
  // Locked decision: no separate web UI; the agents are the front doors.
  assert.doesNotMatch(script, /localhost/)
  assert.doesNotMatch(script, /local page/i)
})

test("seedDemoSession plants the minute-2 decision in a fresh session", async () => {
  const root = await mkdtemp(join(tmpdir(), "sentience-demo-"))
  try {
    const log = await SessionLog.open(root, "demo")
    const seed = await seedDemoSession(log)
    assert.ok(seed.entries >= 60, `entries: ${seed.entries}`)
    assert.equal(log.get(seed.decisionId)?.text, REHEARSAL_DECISION)
    await assert.rejects(seedDemoSession(log), /already has entries/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
