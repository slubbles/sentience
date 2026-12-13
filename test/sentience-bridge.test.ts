import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { SessionLog } from "../src/core/log.js"
import type { RecallResult } from "../src/core/recall.js"
import { VOICE_TOOLS, type VoiceBrowser, type VoiceDesktop } from "../src/voice/tools.js"
import {
  SENTIENCE_TOOL_NAMES,
  createSentienceBridge,
  createSentienceBridgeFromEnv,
  isSentienceTool,
  sentienceInlineTools,
} from "../adapters/opencode/src/voice/sentience.js"
import { toDeclaration } from "../adapters/opencode/src/voice/gemini.js"

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47])

function fakeDesktop(): VoiceDesktop & { acted: string[] } {
  const acted: string[] = []
  return {
    acted,
    async click(x, y) {
      acted.push(`click ${x},${y}`)
      return `clicked (${x}, ${y})`
    },
    async scroll() {
      return "scrolled"
    },
    async type() {
      return "typed"
    },
    async press() {
      return "pressed"
    },
    async holdKey() {
      return "held"
    },
    async focusWindow() {
      return "focused"
    },
    async screenshot() {
      return PNG
    },
  }
}

function fakeBrowser(): VoiceBrowser & { opened: string[] } {
  const opened: string[] = []
  return {
    opened,
    async openUrl(url) {
      opened.push(url)
      return `${url} - Example`
    },
    async screenshot() {
      return PNG
    },
  }
}

const fakeRecall = async (): Promise<RecallResult> => ({
  answer: "You chose the retry approach [000001].",
  promptTokens: 1234,
  completionTokens: 42,
  model: "subq-savant-1.4",
  renderedTokens: 1000,
  included: ["000001"],
  pointers: [],
})

async function withLog(run: (log: SessionLog) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "sentience-bridge-test-"))
  try {
    await run(await SessionLog.open(root, "test"))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test("the bridge registers exactly the five core tools, schemas not copied", () => {
  assert.deepEqual(SENTIENCE_TOOL_NAMES, VOICE_TOOLS.map((tool) => tool.name))
  assert.deepEqual([...SENTIENCE_TOOL_NAMES].sort(), ["act", "ask", "look", "note", "open_url"])

  const inline = sentienceInlineTools()
  assert.equal(inline.length, 5)
  for (const rawTool of inline) {
    const tool = rawTool as Extract<typeof rawTool, { name: string }>
    const core = VOICE_TOOLS.find((candidate) => candidate.name === tool.name)
    assert.ok(core, tool.name)
    // Same object, not a re-typed copy: the declaration is owned by the core.
    assert.equal(tool.parameters, core.parameters)
    assert.equal(tool.description, core.description)
    assert.ok(isSentienceTool(tool.name))
  }
  assert.equal(isSentienceTool("ask_opencode"), false)
  assert.equal(isSentienceTool("web_open"), false)

  // Through the adapter's own Gemini conversion: OBJECT types everywhere.
  // (The core declarations, used by the bridge in the live setup, mark the
  // slow `ask` NON_BLOCKING; the adapter's sync/async contract does not.)
  const declarations = inline.map((tool) => toDeclaration(tool))
  assert.deepEqual(
    declarations.map((d) => d.name),
    VOICE_TOOLS.map((tool) => tool.name),
  )
  for (const declaration of declarations) {
    assert.equal((declaration.parameters as { type: string }).type, "OBJECT", String(declaration.name))
  }
})

test("the bridge routes Gemini tool calls through the Sentience dispatcher", async () => {
  await withLog(async (log) => {
    const browser = fakeBrowser()
    const desktop = fakeDesktop()
    const bridge = createSentienceBridge({ log, browser, desktop, recallQuestion: fakeRecall })
    assert.equal(bridge.enabled, true)
    assert.deepEqual(
      bridge.geminiDeclarations().map((d) => d.name),
      VOICE_TOOLS.map((tool) => tool.name),
    )
    // The slow memory recall must not freeze the spoken loop.
    assert.equal(bridge.geminiDeclarations().find((d) => d.name === "ask")?.behavior, "NON_BLOCKING")
    assert.equal(bridge.geminiToolBlock().length, 1)

    const noted = (await bridge.onTool({ id: "c1", name: "note", parameters: { text: "we chose retries" } })) as {
      text?: string
    }
    assert.match(String(noted.text), /^noted /)
    assert.ok(log.all().some((e) => e.kind === "note" && e.text === "we chose retries"))

    const opened = (await bridge.onTool({
      id: "c2",
      name: "open_url",
      parameters: { url: "https://example.com" },
    })) as { text?: string }
    assert.equal(opened.text, "https://example.com - Example")
    assert.deepEqual(browser.opened, ["https://example.com"])

    const acted = (await bridge.onTool({
      id: "c3",
      name: "act",
      parameters: { action: "click", x: 10, y: 20 },
    })) as { text?: string }
    assert.equal(acted.text, "clicked (10, 20)")

    const asked = (await bridge.onTool({ id: "c4", name: "ask", parameters: { question: "what did we choose?" } })) as {
      text?: string
    }
    assert.match(String(asked.text), /retry approach/)

    const unknown = (await bridge.onTool({ id: "c5", name: "dance", parameters: {} })) as { error?: string }
    assert.match(String(unknown.error), /unknown Sentience tool/)
  })
})

test("handleGeminiMessage answers in Gemini Live wire format", async () => {
  await withLog(async (log) => {
    const bridge = createSentienceBridge({ log, browser: fakeBrowser(), desktop: fakeDesktop(), recallQuestion: fakeRecall })
    const sent: unknown[] = []
    await bridge.handleGeminiMessage(
      {
        toolCall: {
          functionCalls: [
            { id: "call-1", name: "note", args: { text: "remember this" } },
            { id: "call-2", name: "not_sentience", args: {} },
          ],
        },
      },
      (message) => sent.push(message),
    )
    // Only the Sentience call is answered here; the adapter's loop owns the rest.
    assert.equal(sent.length, 1)
    const message = sent[0] as {
      toolResponse: { functionResponses: { id?: string; name: string; response: Record<string, unknown> }[] }
    }
    const response = message.toolResponse.functionResponses[0]
    assert.equal(response.id, "call-1")
    assert.equal(response.name, "note")
    assert.match(String(response.response.text), /^noted /)
    assert.ok(log.all().some((e) => e.kind === "note" && e.text === "remember this"))
  })
})

test("spoken turns are auto-logged into the SessionLog, non-blocking", async () => {
  await withLog(async (log) => {
    const bridge = createSentienceBridge({ log, browser: fakeBrowser(), desktop: fakeDesktop(), recallQuestion: fakeRecall })
    // Fire-and-forget: returns immediately, entries land on flush.
    assert.equal(bridge.logTurn("user", "what did we decide?"), undefined)
    bridge.logTurn("assistant", "We chose retries [000001].")
    bridge.logTurn("user", "   ")
    await bridge.flush()

    const spoken = log.all().filter((e) => e.source === "voice" && (e.kind === "user" || e.kind === "assistant"))
    assert.equal(spoken.length, 2)
    assert.deepEqual(
      spoken.map((e) => [e.kind, e.text]),
      [
        ["user", "what did we decide?"],
        ["assistant", "We chose retries [000001]."],
      ],
    )
    // And it is really on disk, not just in the in-memory cache.
    const onDisk = (await readFile(log.path(), "utf8"))
      .trim()
      .split("\n")
      .map((line: string) => JSON.parse(line) as { text: string })
    assert.ok(onDisk.some((e) => e.text === "what did we decide?"))
  })
})

test("a failing log never breaks the turn: logTurn swallows, flush settles", async () => {
  const failingLog = {
    append: async () => {
      throw new Error("disk on fire")
    },
  } as unknown as SessionLog
  const bridge = createSentienceBridge({ log: failingLog })
  assert.doesNotThrow(() => bridge.logTurn("user", "hello?"))
  await bridge.flush()
})

test("without Sentience configured the bridge is disabled and harmless", async () => {
  const bridge = createSentienceBridge(null)
  assert.equal(bridge.enabled, false)
  assert.deepEqual(bridge.inlineTools(), [])
  assert.deepEqual(bridge.geminiDeclarations(), [])
  assert.deepEqual(bridge.geminiToolBlock(), [])
  assert.doesNotThrow(() => bridge.logTurn("assistant", "still talking"))
  await bridge.flush()
  const output = (await bridge.onTool({ id: "c1", name: "note", parameters: { text: "x" } })) as { error?: string }
  assert.match(String(output.error), /not available/)

  const sent: unknown[] = []
  await bridge.handleGeminiMessage(
    { toolCall: { functionCalls: [{ id: "c9", name: "ask", args: { question: "?" } }] } },
    (message) => sent.push(message),
  )
  assert.equal(sent.length, 1)
  const response = (sent[0] as { toolResponse: { functionResponses: { response: { error?: string } }[] } }).toolResponse
    .functionResponses[0].response
  assert.match(String(response.error), /not available/)
})

test("the env factory opens SENTIENCE_HOME, and fails safe on a bad path", async () => {
  const root = await mkdtemp(join(tmpdir(), "sentience-bridge-env-"))
  try {
    const bridge = await createSentienceBridgeFromEnv({ SENTIENCE_HOME: root, SENTIENCE_SESSION: "voice-test" })
    assert.equal(bridge.enabled, true)
    bridge.logTurn("user", "from the env factory")
    await bridge.flush()
    const reopened = await SessionLog.open(root, "voice-test")
    assert.ok(reopened.all().some((e) => e.kind === "user" && e.text === "from the env factory"))

    // SENTIENCE_HOME pointing at a regular file cannot be opened as a root:
    // the factory resolves a disabled bridge instead of rejecting.
    const filePath = join(root, "not-a-dir")
    await writeFile(filePath, "x")
    const broken = await createSentienceBridgeFromEnv({ SENTIENCE_HOME: filePath, SENTIENCE_SESSION: "voice-test" })
    assert.equal(broken.enabled, false)
    assert.doesNotThrow(() => broken.logTurn("user", "ignored"))
    await broken.flush()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("SENTIENCE_CORE_PATH loads the core from a checkout", async () => {
  const home = await mkdtemp(join(tmpdir(), "sentience-bridge-core-path-"))
  try {
    const repoRoot = fileURLToPath(new URL("..", import.meta.url))
    const bridge = await createSentienceBridgeFromEnv({
      SENTIENCE_CORE_PATH: repoRoot,
      SENTIENCE_HOME: home,
      SENTIENCE_SESSION: "core-path-test",
    })
    assert.equal(bridge.enabled, true)
    assert.deepEqual(
      bridge.declarations().map((tool) => tool.name),
      VOICE_TOOLS.map((tool) => tool.name),
    )
    bridge.logTurn("user", "loaded via SENTIENCE_CORE_PATH")
    await bridge.flush()
    const reopened = await SessionLog.open(home, "core-path-test")
    assert.ok(reopened.all().some((e) => e.kind === "user" && e.text === "loaded via SENTIENCE_CORE_PATH"))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("SENTIENCE_CORE_PATH pointing at a dist folder loads that core", async () => {
  const root = await mkdtemp(join(tmpdir(), "sentience-bridge-fake-dist-"))
  const holder = globalThis as { __fakeCoreLog?: { root: string; sessionId: string; entries: unknown[] } }
  try {
    const dist = join(root, "dist")
    await mkdir(join(dist, "voice"), { recursive: true })
    await mkdir(join(dist, "core"), { recursive: true })
    await writeFile(
      join(dist, "voice", "tools.js"),
      'export const VOICE_TOOLS = [{ name: "fake_note", description: "fake", parameters: { type: "object", properties: {} } }]\n',
    )
    await writeFile(
      join(dist, "voice", "engines.js"),
      [
        'import { VOICE_TOOLS } from "./tools.js"',
        "export function createVoiceEngine() {",
        "  return {",
        '    id: "fake",',
        "    declarations: () => VOICE_TOOLS,",
        "    geminiDeclarations: () => VOICE_TOOLS.map((tool) => ({ name: tool.name })),",
        "    geminiToolBlock: () => [{}],",
        "    dispatch: async (call) => ({ output: { text: `fake:${call.name}` } }),",
        "  }",
        "}",
        "",
      ].join("\n"),
    )
    await writeFile(
      join(dist, "voice", "gemini-live.js"),
      [
        "export function toolCallsFromMessage(message) {",
        "  return (message.toolCall.functionCalls ?? []).map((call) => ({ id: call.id, name: call.name, args: call.args ?? {} }))",
        "}",
        "export function toFunctionResponseMessage(call, result) {",
        "  return { toolResponse: { functionResponses: [{ id: call.id, name: call.name, response: result.output }] } }",
        "}",
        "",
      ].join("\n"),
    )
    await writeFile(
      join(dist, "core", "log.js"),
      [
        "export class SessionLog {",
        "  static async open(root, sessionId) {",
        "    const entries = []",
        "    globalThis.__fakeCoreLog = { root, sessionId, entries }",
        "    return { append: async (entry) => { entries.push(entry) } }",
        "  }",
        "}",
        "",
      ].join("\n"),
    )

    const bridge = await createSentienceBridgeFromEnv({
      SENTIENCE_CORE_PATH: dist,
      SENTIENCE_HOME: join(root, "home"),
      SENTIENCE_SESSION: "fake-test",
    })
    assert.equal(bridge.enabled, true)
    assert.deepEqual(
      bridge.declarations().map((tool) => tool.name),
      ["fake_note"],
    )
    assert.deepEqual(
      bridge.inlineTools().map((tool) => (tool as { name: string }).name),
      ["fake_note"],
    )
    const output = (await bridge.onTool({ id: "c1", name: "fake_note", parameters: {} })) as { text?: string }
    assert.equal(output.text, "fake:fake_note")
    bridge.logTurn("user", "hello from the fake core")
    await bridge.flush()
    assert.equal(holder.__fakeCoreLog?.sessionId, "fake-test")
    assert.ok(
      (holder.__fakeCoreLog?.entries as { text?: string }[] | undefined)?.some(
        (entry) => entry.text === "hello from the fake core",
      ),
    )
  } finally {
    delete holder.__fakeCoreLog
    await rm(root, { recursive: true, force: true })
  }
})

test("a SENTIENCE_CORE_PATH that cannot be loaded stays disabled and harmless", async () => {
  const bridge = await createSentienceBridgeFromEnv({
    SENTIENCE_CORE_PATH: join(tmpdir(), "sentience-no-such-core-checkout"),
    SENTIENCE_HOME: join(tmpdir(), "sentience-no-such-core-home"),
    SENTIENCE_SESSION: "nowhere",
  })
  assert.equal(bridge.enabled, false)
  assert.deepEqual(bridge.inlineTools(), [])
  assert.doesNotThrow(() => bridge.logTurn("user", "ignored"))
  await bridge.flush()
  const output = (await bridge.onTool({ id: "c1", name: "note", parameters: { text: "x" } })) as { error?: string }
  assert.match(String(output.error), /not available/)

  // An empty SENTIENCE_CORE_PATH means unset: the in-repo core still loads.
  const home = await mkdtemp(join(tmpdir(), "sentience-bridge-empty-core-path-"))
  try {
    const inRepo = await createSentienceBridgeFromEnv({
      SENTIENCE_CORE_PATH: "  ",
      SENTIENCE_HOME: home,
      SENTIENCE_SESSION: "empty-core-path-test",
    })
    assert.equal(inRepo.enabled, true)
    await inRepo.flush()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
