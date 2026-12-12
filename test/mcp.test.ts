import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir, homedir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { defaultRoot } from "../src/core/mcp.js"
import { settingsDir } from "../src/hands/permissions.js"
import { defaultProfileDir } from "../src/hands/browser.js"

/**
 * Wire-level smoke for the memory core: a real MCP client over stdio drives
 * `sentience mcp` exactly the way Hermes and OpenCode do. `recall` is
 * deliberately not called here - it spends a Savant request; it is covered
 * by the live agent smokes, not unit tests.
 */
async function withServer(run: (client: Client) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "sentience-mcp-test-"))
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "src/cli.ts", "mcp"],
    env: {
      ...process.env,
      SENTIENCE_HOME: root,
      SENTIENCE_SESSION: "mcp-test",
    },
  })
  const client = new Client({ name: "sentience-test", version: "0.0.1" })
  try {
    await client.connect(transport)
    await run(client)
  } finally {
    await client.close().catch(() => {})
    await rm(root, { recursive: true, force: true })
  }
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const first = result.content[0]
  assert.equal(first?.type, "text", `expected text content, got ${JSON.stringify(result.content)}`)
  return (first as { type: "text"; text: string }).text
}

test("mcp server lists the memory tools agents call", async () => {
  await withServer(async (client) => {
    const { tools } = await client.listTools()
    const names = tools.map((t) => t.name)
    for (const expected of ["recall", "search_log", "expand", "session_info", "log_turn"]) {
      assert.ok(names.includes(expected), `missing tool ${expected} (have: ${names.join(", ")})`)
    }
    const recall = tools.find((t) => t.name === "recall")
    assert.ok(recall, "recall tool present")
    assert.match(recall.description ?? "", /whole session log/)
  })
})

test("log_turn writes, search_log finds, expand reads back verbatim", async () => {
  await withServer(async (client) => {
    const logged = await client.callTool({
      name: "log_turn",
      arguments: { text: "we decided to retry only transient fetch failures", kind: "decision", source: "test" },
    })
    assert.match(textOf(logged), /^logged 000001$/)

    const hits = await client.callTool({ name: "search_log", arguments: { query: "transient fetch" } })
    assert.match(textOf(hits), /\[000001\]/)

    const expanded = await client.callTool({ name: "expand", arguments: { id: "000001" } })
    assert.equal(textOf(expanded), "we decided to retry only transient fetch failures")

    const missing = await client.callTool({ name: "expand", arguments: { id: "999999" } })
    assert.equal(missing.isError, true)

    const info = textOf(await client.callTool({ name: "session_info", arguments: {} }))
    assert.match(info, /session: mcp-test/)
    assert.match(info, /entries: 1/)
  })
})

test("empty SENTIENCE_HOME means ~/.sentience everywhere, not cwd", () => {
  const prev = process.env.SENTIENCE_HOME
  try {
    for (const blank of ["", "   "]) {
      process.env.SENTIENCE_HOME = blank
      const home = join(homedir(), ".sentience")
      assert.equal(defaultRoot(), home)
      assert.equal(settingsDir(), home)
      assert.equal(defaultProfileDir(), join(home, "chrome-profile"))
    }
  } finally {
    if (prev === undefined) delete process.env.SENTIENCE_HOME
    else process.env.SENTIENCE_HOME = prev
  }
})
