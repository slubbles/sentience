import assert from "node:assert/strict"
import { test } from "node:test"
import type { LogEntry } from "../src/core/log.js"
import { curate, curateBatch, parseDecision, parseSnapResponse, ruleDecision } from "../src/core/curator.js"

function entry(extra: Partial<LogEntry> = {}): LogEntry {
  return { id: "000001", ts: "2026-12-13T00:00:00Z", kind: "tool_result", source: "test", text: "ok", ...extra }
}

test("user words and errors are important, and rules decisions say so", () => {
  const a = ruleDecision(entry({ kind: "user", text: "change the retry logic" }))
  assert.equal(a.label, "important")
  assert.equal(a.source, "rules")
  assert.equal(ruleDecision(entry({ text: "Error: connection refused" })).label, "important")
})

test("a huge ordinary dump is routine, not noise, and keeps a summary", () => {
  const decision = ruleDecision(entry({ text: "x".repeat(9000) }))
  assert.equal(decision.label, "routine")
  assert.equal(decision.render, "summary")
  assert.ok(decision.summary.length <= 160)
})

test("parseDecision accepts a valid legacy answer as a Snap decision", () => {
  const decision = parseDecision("000007", '{"label":"noise","summary":"repeated retries","render":"pointer"}')
  assert.deepEqual(decision, { id: "000007", label: "noise", summary: "repeated retries", render: "pointer", source: "snap" })
})

test("parseDecision rejects junk so the caller falls back", () => {
  assert.equal(parseDecision("000007", "no json here"), null)
  assert.equal(parseDecision("000007", '{"label":"weird","summary":"x","render":"full"}'), null)
  assert.equal(parseDecision("000007", '{"label":"routine","summary":"x","render":"nope"}'), null)
  assert.equal(parseDecision("000007", '{"label":"routine"'), null)
})

test("parseSnapResponse reads answers choices and confidence, rejects invalid choices", () => {
  const payload = {
    model: "subq-snap-1.3",
    answers: {
      label: { type: "choice", choice: "important", probabilities: { important: 0.93 }, confidence: 0.93 },
      render: { type: "choice", choice: "full", probabilities: { full: 0.88 }, confidence: 0.88 },
    },
  }
  const decision = parseSnapResponse("000009", "decided to cache pages", payload)
  assert.equal(decision?.source, "snap")
  assert.equal(decision?.label, "important")
  assert.equal(decision?.render, "full")
  assert.equal(decision?.labelConfidence, 0.93)
  assert.equal(decision?.renderConfidence, 0.88)
  assert.equal(decision?.confidence, 0.93)
  assert.equal(parseSnapResponse("000009", "x", { answers: { label: { choice: "weird" }, render: { choice: "full" } } }), null)
  assert.equal(parseSnapResponse("000009", "x", { answers: { label: { choice: "routine" } } }), null)
})

function snapOk(): Response {
  return new Response(JSON.stringify({
    model: "subq-snap-1.3",
    answers: {
      label: { type: "choice", choice: "important", confidence: 0.93 },
      render: { type: "choice", choice: "full", confidence: 0.88 },
    },
    usage: { input_tokens: 477, output_tokens: 0 },
  }), { status: 200, headers: { "content-type": "application/json" } })
}

test("curate posts to the Decisions API with the documented shape", async () => {
  let seenUrl = ""
  let seenInit: RequestInit | undefined
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    seenUrl = String(url)
    seenInit = init
    return snapOk()
  }) as typeof fetch
  const decision = await curate(entry({ text: "we decided to cache the list" }), { apiKey: "test-key", fetch: fetchFn })
  assert.ok(seenUrl.endsWith("/v1/systemone"), seenUrl)
  assert.equal(seenInit?.method, "POST")
  const headers = seenInit?.headers as Record<string, string>
  assert.equal(headers.Authorization, "Bearer test-key")
  assert.equal(headers["Content-Type"], "application/json")
  const body = JSON.parse(String(seenInit?.body)) as Record<string, any>
  assert.equal(body.model, "subq-snap-1.3")
  assert.equal(body.questions.label.type, "choice")
  assert.equal(body.questions.render.type, "choice")
  assert.deepEqual(Object.keys(body.questions.label.criteria).sort(), ["important", "noise", "routine"])
  assert.deepEqual(Object.keys(body.questions.render.criteria).sort(), ["full", "pointer", "summary"])
  assert.match(String(body.state), /we decided to cache/)
  assert.match(String(body.state), /000001/)
  assert.equal(decision.source, "snap")
  assert.equal(decision.label, "important")
  assert.equal(decision.render, "full")
  assert.equal(decision.labelConfidence, 0.93)
  assert.equal(decision.renderConfidence, 0.88)
})

test("a 400 from Snap falls back to rules with the error recorded, never counted as Snap", async () => {
  const fetchFn = (async () => new Response(JSON.stringify({
    detail: { error_type: "invalid_request", message: "Model 'subq-snap-1.3' does not support completions requests" },
  }), { status: 400 })) as typeof fetch
  const result = await curateBatch([entry()], { apiKey: "test-key", fetch: fetchFn })
  assert.equal(result.curated, 1)
  assert.equal(result.viaSnap, 0)
  assert.equal(result.viaRules, 1)
  assert.equal(result.decisions[0].source, "rules")
  assert.equal(result.errors.length, 1)
  assert.match(result.lastError ?? "", /400/)
  assert.match(result.lastError ?? "", /does not support completions/)
})

test("missing key and offline mode use rules without calling fetch", async () => {
  const fetchFn = (async () => { throw new Error("fetch must not be called") }) as unknown as typeof fetch
  const missing = await curate(entry({ kind: "user", text: "hello" }), { apiKey: "", fetch: fetchFn })
  assert.equal(missing.source, "rules")
  const offline = await curate(entry({ kind: "user", text: "hello" }), { apiKey: "test-key", offline: true, fetch: fetchFn })
  assert.equal(offline.source, "rules")
  assert.equal(offline.error, undefined)
})

test("an invalid Snap choice counts as a failure and falls back to rules", async () => {
  const fetchFn = (async () => new Response(JSON.stringify({
    answers: { label: { choice: "weird" }, render: { choice: "full" } },
  }), { status: 200 })) as typeof fetch
  const result = await curateBatch([entry()], { apiKey: "test-key", fetch: fetchFn })
  assert.equal(result.viaSnap, 0)
  assert.equal(result.viaRules, 1)
  assert.match(result.lastError ?? "", /invalid or missing/)
})

test("429 responses are retried and can still succeed via Snap", async () => {
  let calls = 0
  const fetchFn = (async () => {
    calls += 1
    if (calls === 1) return new Response(JSON.stringify({ detail: { message: "rate limited" } }), { status: 429 })
    return snapOk()
  }) as typeof fetch
  const result = await curateBatch([entry()], { apiKey: "test-key", fetch: fetchFn, sleep: async () => {} })
  assert.equal(calls, 2)
  assert.equal(result.viaSnap, 1)
  assert.equal(result.viaRules, 0)
  assert.deepEqual(result.errors, [])
  assert.equal(result.lastError, null)
})

test("batch counts mix Snap and rule entries honestly", async () => {
  let calls = 0
  const fetchFn = (async () => {
    calls += 1
    if (calls === 1) return snapOk()
    return new Response(JSON.stringify({ detail: { message: "boom" } }), { status: 400 })
  }) as typeof fetch
  const result = await curateBatch([entry({ id: "000001" }), entry({ id: "000002" })], { apiKey: "k", fetch: fetchFn })
  assert.equal(result.curated, 2)
  assert.equal(result.viaSnap, 1)
  assert.equal(result.viaRules, 1)
  assert.equal(result.decisions[0].source, "snap")
  assert.equal(result.decisions[1].source, "rules")
})
