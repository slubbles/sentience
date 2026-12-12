import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { SessionLog } from "../src/core/log.js"
import { REHEARSAL_DECISION, runRehearsal } from "../src/core/rehearsal.js"

async function withLog(run: (log: SessionLog, root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "sentience-rehearsal-"))
  try {
    await run(await SessionLog.open(root, "rehearsal"), root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test("offline rehearsal: 30-minute seeded log carries the minute-2 decision verbatim", async () => {
  await withLog(async (log) => {
    const report = await runRehearsal(log)
    assert.equal(report.ok, true)
    assert.equal(report.live, false)
    assert.ok(report.entries >= 60, `entries: ${report.entries}`)
    assert.ok(report.spanMinutes >= 30, `span: ${report.spanMinutes}`)
    assert.equal(report.decisionRenderedInFull, true)
    assert.equal(report.decisionVerbatim, true)
    // The decision sits far outside the verbatim-recent window, so it is
    // rendered in full because it was labelled important, not by recency.
    const index = log.all().findIndex((e) => e.id === report.decisionId)
    assert.ok(index >= 0 && index < log.all().length - 20, `decision index ${index}`)
    assert.equal(log.get(report.decisionId)?.text, REHEARSAL_DECISION)
  })
})

test("seeding refuses a session that already has entries", async () => {
  await withLog(async (log) => {
    await runRehearsal(log)
    await assert.rejects(runRehearsal(log), /already has entries/)
  })
})

test("live rehearsal grades the citation and the limit (injected recall)", async () => {
  await withLog(async (log) => {
    const report = await runRehearsal(log, {
      live: true,
      recallQuestion: async (l) => {
        const decision = l.all().find((e) => e.text === REHEARSAL_DECISION)
        return {
          answer: `You chose at most 3 times with exponential backoff [${decision?.id}].`,
          promptTokens: 1234,
          completionTokens: 42,
          model: "fake",
          renderedTokens: 1000,
          included: [],
          pointers: [],
        }
      },
    })
    assert.equal(report.ok, true)
    assert.equal(report.citationFound, true)
    assert.equal(report.answerMentionsLimit, true)
    assert.equal(report.promptTokens, 1234)
  })

  await withLog(async (log) => {
    const report = await runRehearsal(log, {
      live: true,
      recallQuestion: async () => ({
        answer: "No citation and no limit here.",
        promptTokens: 10,
        completionTokens: 5,
        model: "fake",
        renderedTokens: 10,
        included: [],
        pointers: [],
      }),
    })
    assert.equal(report.ok, false)
    assert.equal(report.citationFound, false)
  })
})
