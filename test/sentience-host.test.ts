import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { SessionLog } from "../src/core/log.js"
import { VOICE_TOOLS } from "../src/voice/tools.js"
import { createSentienceHost } from "../adapters/opencode/src/voice/sentience-host.js"
import { createSentienceClient, type SentienceRpc } from "../adapters/opencode/src/voice/sentience-client.js"

function rpcFor(env: Record<string, string>): SentienceRpc {
  const host = createSentienceHost(env)
  return async (input) => {
    const payload = input.payload ? JSON.parse(input.payload) : undefined
    return { json: JSON.stringify((await host.handle(input.action, payload)) ?? null) }
  }
}

test("window client reaches the server-side core over the sentience RPC", async () => {
  const home = await mkdtemp(join(tmpdir(), "sentience-host-"))
  try {
    const repoRoot = fileURLToPath(new URL("..", import.meta.url))
    const bridge = await createSentienceClient(
      rpcFor({ SENTIENCE_CORE_PATH: repoRoot, SENTIENCE_HOME: home, SENTIENCE_SESSION: "host-test" }),
    )
    assert.equal(bridge.enabled, true)
    assert.deepEqual(bridge.inlineTools().map((tool) => (tool as { name: string }).name), VOICE_TOOLS.map((tool) => tool.name))
    assert.deepEqual(bridge.declarations().map((tool) => tool.name), VOICE_TOOLS.map((tool) => tool.name))
    assert.ok(bridge.isSentienceTool("ask"))
    assert.equal(bridge.isSentienceTool("web_search"), false)
    const ask = bridge.geminiDeclarations(true).find((d) => d.name === "ask")
    assert.equal(ask?.behavior, "NON_BLOCKING")

    bridge.logTurn("user", "spoken through the RPC")
    bridge.logTurn("assistant", "heard you")
    await bridge.flush()
    const log = await SessionLog.open(home, "host-test")
    assert.ok(log.all().some((e) => e.kind === "user" && e.text === "spoken through the RPC"))
    assert.ok(log.all().some((e) => e.kind === "assistant" && e.text === "heard you"))

    const unknown = (await bridge.onTool({ id: "1", name: "nope", parameters: {} })) as { error?: string }
    assert.match(unknown.error ?? "", /unknown Sentience tool/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("a host with no core gives a disabled bridge, never a throw", async () => {
  const home = await mkdtemp(join(tmpdir(), "sentience-host-none-"))
  try {
    const host = createSentienceHost({ SENTIENCE_CORE_PATH: join(home, "missing"), SENTIENCE_HOME: join(home, "h") })
    const info = (await host.handle("info")) as { enabled: boolean; corePath?: string }
    // The checkout fallback still finds this repo's core.
    assert.equal(info.enabled, true)
    const broken = await createSentienceClient(async () => {
      throw new Error("server gone")
    })
    assert.equal(broken.enabled, false)
    assert.doesNotThrow(() => broken.logTurn("user", "ignored"))
    await broken.flush()
    const answer = (await broken.onTool({ id: "1", name: "ask", parameters: {} })) as { error?: string }
    assert.match(answer.error ?? "", /not available/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
