import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { SessionLog } from "../src/core/log.js"
import { checkDemoReadiness, formatDemoScript, seedDemoSession } from "../src/core/demo.js"
import { REHEARSAL_DECISION } from "../src/core/rehearsal.js"
import { renderLog } from "../src/core/render.js"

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

test("large seed lands in the token target range and keeps the retry decision verbatim in the render", async () => {
  const root = await mkdtemp(join(tmpdir(), "sentience-demo-large-"))
  try {
    const log = await SessionLog.open(root, "demo")
    const target = 50_000
    const seed = await seedDemoSession(log, { tokens: target })
    assert.ok(seed.entries > 60, `entries: ${seed.entries}`)
    assert.ok(
      seed.renderedTokens >= target * 0.9 && seed.renderedTokens <= target * 1.1,
      `rendered tokens ${seed.renderedTokens} outside 10% of ${target}`,
    )
    assert.equal(seed.promptTokens, seed.renderedTokens)
    assert.equal(log.get(seed.decisionId)?.text, REHEARSAL_DECISION)
    const rendered = renderLog(log.all())
    assert.equal(rendered.tokens, seed.renderedTokens)
    assert.ok(rendered.text.includes(REHEARSAL_DECISION), "rendered log lost the minute-2 decision")
    assert.ok(rendered.included.includes(seed.decisionId))
    // Buried extra decisions are present too, not one repeated block.
    const decisions = log.all().filter((e) => e.kind === "decision")
    assert.ok(decisions.length >= 4, `decision entries: ${decisions.length}`)
    const texts = new Set(log.all().map((e) => e.text))
    assert.ok(texts.size > seed.entries * 0.9, "entries look like one repeated block")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("large seed scales to 500000 tokens and still renders the retry decision", async () => {
  const root = await mkdtemp(join(tmpdir(), "sentience-demo-500k-"))
  try {
    const log = await SessionLog.open(root, "demo")
    const target = 500_000
    const started = Date.now()
    const seed = await seedDemoSession(log, { tokens: target })
    const elapsedMs = Date.now() - started
    assert.ok(
      seed.renderedTokens >= target * 0.9 && seed.renderedTokens <= target * 1.1,
      `rendered tokens ${seed.renderedTokens} outside 10% of ${target}`,
    )
    assert.ok(elapsedMs < 30_000, `500k seed took ${elapsedMs}ms`)
    const rendered = renderLog(log.all())
    assert.ok(rendered.text.includes(REHEARSAL_DECISION))
    assert.equal(log.get(seed.decisionId)?.text, REHEARSAL_DECISION)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
