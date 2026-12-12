import assert from "node:assert/strict"
import { test } from "node:test"
import type { LogEntry } from "../src/core/log.js"
import { renderLog } from "../src/core/render.js"

function entry(id: string, text: string, extra: Partial<LogEntry> = {}): LogEntry {
  return { id, ts: "2026-12-13T00:00:00Z", kind: "tool_result", source: "test", text, ...extra }
}

test("nothing is dropped: unlabelled old entries are shown in full", () => {
  const entries = [entry("000001", "old but important"), entry("000002", "recent")]
  const out = renderLog(entries, { verbatimRecent: 1 })
  assert.match(out.text, /old but important/)
  assert.deepEqual(out.included, ["000001", "000002"])
})

test("labels change the view, not the existence of the entry", () => {
  const entries = [
    entry("000001", "a very long dump", { label: "noise" }),
    entry("000002", "the retry logic was moved", { label: "important" }),
    entry("000003", "latest turn"),
  ]
  const out = renderLog(entries, { verbatimRecent: 1 })
  assert.match(out.text, /\[000001 .*expand\("000001"\)/)
  assert.doesNotMatch(out.text, /a very long dump/)
  assert.match(out.text, /the retry logic was moved/)
  assert.deepEqual(out.pointers, ["000001"])
})

test("a summary replaces the raw text but keeps the id addressable", () => {
  const entries = [entry("000001", "raw ".repeat(200), { label: "routine", summary: "big raw dump" }), entry("000002", "now")]
  const out = renderLog(entries, { verbatimRecent: 1 })
  assert.match(out.text, /big raw dump/)
  assert.match(out.text, /expand\("000001"\)/)
})

test("budget degrades old entries instead of removing them", () => {
  const entries = [
    entry("000001", "x".repeat(4000)),
    entry("000002", "y".repeat(4000)),
    entry("000003", "recent"),
  ]
  const out = renderLog(entries, { verbatimRecent: 1, budgetTokens: 500 })
  assert.equal(out.pointers.length, 2)
  assert.match(out.text, /000001/)
  assert.match(out.text, /000002/)
  assert.equal(out.included[0], "000003")
})
