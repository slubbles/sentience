import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { SessionLog } from "../src/core/log.js"

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "sentience-test-"))
  try {
    await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test("append survives reopen, order and ids preserved", async () => {
  await withRoot(async (root) => {
    const first = await SessionLog.open(root, "s1")
    await first.append({ kind: "user", source: "test", text: "one" })
    await first.append({ kind: "assistant", source: "test", text: "two" })
    await first.append({ kind: "tool_result", source: "test", text: "three" })

    const reopened = await SessionLog.open(root, "s1")
    const entries = reopened.all()
    assert.deepEqual(entries.map((e) => e.text), ["one", "two", "three"])
    assert.deepEqual(entries.map((e) => e.id), ["000001", "000002", "000003"])

    const next = await reopened.append({ kind: "note", source: "test", text: "four" })
    assert.equal(next.id, "000004")
  })
})

test("raw text is never rewritten when a label is added", async () => {
  await withRoot(async (root) => {
    const log = await SessionLog.open(root, "s1")
    const entry = await log.append({ kind: "tool_result", source: "hands", text: "x".repeat(500) })
    await log.label({ id: entry.id, label: "noise", summary: "long dump" })

    const reopened = await SessionLog.open(root, "s1")
    const again = reopened.get(entry.id)
    assert.equal(again?.text.length, 500)
    assert.equal(again?.label, "noise")
    assert.equal(again?.summary, "long dump")
  })
})

test("blobs are written under the session folder", async () => {
  await withRoot(async (root) => {
    const log = await SessionLog.open(root, "s1")
    const name = await log.writeBlob(Buffer.from([1, 2, 3]))
    assert.match(name, /^blobs\/000001\.png$/)
  })
})

test("a long-lived instance sees entries another writer appended, and ids do not collide", async () => {
  await withRoot(async (root) => {
    // Two open instances stand in for two processes sharing one log file:
    // Hermes' pooled MCP server and OpenCode's, or server + CLI.
    const pooled = await SessionLog.open(root, "shared")
    const other = await SessionLog.open(root, "shared")

    await other.append({ kind: "note", source: "cli", text: "written elsewhere" })
    assert.equal(pooled.all().length, 0, "cache is stale until refreshed")

    await pooled.refresh()
    assert.deepEqual(pooled.all().map((e) => e.text), ["written elsewhere"])

    // append() refreshes internally, so the next id comes from disk.
    const mine = await pooled.append({ kind: "note", source: "mcp", text: "second, not a duplicate id" })
    assert.equal(mine.id, "000002")
    assert.equal(other.get("000002"), undefined)
    await other.refresh()
    assert.equal(other.all().length, 2)
  })
})
