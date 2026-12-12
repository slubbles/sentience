import assert from "node:assert/strict"
import { test } from "node:test"
import type { LogEntry } from "../src/core/log.js"
import { parseDecision, ruleDecision } from "../src/core/curator.js"

function entry(extra: Partial<LogEntry> = {}): LogEntry {
  return { id: "000001", ts: "2026-12-13T00:00:00Z", kind: "tool_result", source: "test", text: "ok", ...extra }
}

test("user words and errors are important", () => {
  assert.equal(ruleDecision(entry({ kind: "user", text: "change the retry logic" })).label, "important")
  assert.equal(ruleDecision(entry({ text: "Error: connection refused" })).label, "important")
})

test("a huge ordinary dump is routine, not noise, and keeps a summary", () => {
  const decision = ruleDecision(entry({ text: "x".repeat(9000) }))
  assert.equal(decision.label, "routine")
  assert.equal(decision.render, "summary")
  assert.ok(decision.summary.length <= 160)
})

test("parseDecision accepts a valid answer", () => {
  const decision = parseDecision("000007", '{"label":"noise","summary":"repeated retries","render":"pointer"}')
  assert.deepEqual(decision, { id: "000007", label: "noise", summary: "repeated retries", render: "pointer" })
})

test("parseDecision rejects junk so the caller falls back", () => {
  assert.equal(parseDecision("000007", "no json here"), null)
  assert.equal(parseDecision("000007", '{"label":"weird","summary":"x","render":"full"}'), null)
  assert.equal(parseDecision("000007", '{"label":"routine","summary":"x","render":"nope"}'), null)
  assert.equal(parseDecision("000007", '{"label":"routine"'), null)
})
