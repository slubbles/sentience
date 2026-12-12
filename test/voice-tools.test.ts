import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { SessionLog } from "../src/core/log.js"
import type { RecallResult } from "../src/core/recall.js"
import { createVoiceEngine } from "../src/voice/engines.js"
import {
  VOICE_SYSTEM_PROMPT,
  geminiToolBlock,
  toFunctionResponseMessage,
  toolCallsFromMessage,
  upperCaseTypes,
} from "../src/voice/gemini-live.js"
import { VOICE_TOOLS, dispatchVoiceTool, type VoiceBrowser, type VoiceDesktop } from "../src/voice/tools.js"

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47])

function fakeDesktop(): VoiceDesktop & { acted: string[] } {
  const acted: string[] = []
  return {
    acted,
    async click(x, y, opts) {
      acted.push(`click ${x},${y} ${opts?.button ?? "left"}${opts?.double ? " double" : ""}`)
      return `clicked (${x}, ${y})`
    },
    async scroll(x, y, notches) {
      acted.push(`scroll ${x},${y} ${notches}`)
      return `scrolled ${notches} at (${x}, ${y})`
    },
    async type(text) {
      acted.push(`type ${text}`)
      return `typed ${text.length} chars`
    },
    async press(key) {
      acted.push(`press ${key}`)
      return `pressed ${key}`
    },
    async holdKey(key, ms) {
      acted.push(`hold ${key} ${ms ?? 1000}`)
      return `held ${key}`
    },
    async focusWindow(title) {
      acted.push(`focus ${title}`)
      return `focused window matching "${title}"`
    },
    async screenshot() {
      acted.push("desktop screenshot")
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
      opened.push("screenshot")
      return PNG
    },
  }
}

async function withLog(run: (log: SessionLog) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "sentience-voice-test-"))
  try {
    await run(await SessionLog.open(root, "test"))
  } finally {
    await rm(root, { recursive: true, force: true })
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

test("the five milestone-9 tools are declared once, with required args", () => {
  assert.deepEqual(
    VOICE_TOOLS.map((tool) => tool.name),
    ["look", "act", "open_url", "ask", "note"],
  )
  for (const tool of VOICE_TOOLS) {
    const params = tool.parameters as { type?: string; required?: string[] }
    assert.equal(params.type, "object", tool.name)
  }
  const byName = new Map(VOICE_TOOLS.map((tool) => [tool.name, tool.parameters as { required?: string[] }]))
  assert.deepEqual(byName.get("act")?.required, ["action"])
  assert.deepEqual(byName.get("open_url")?.required, ["url"])
  assert.deepEqual(byName.get("ask")?.required, ["question"])
  assert.deepEqual(byName.get("note")?.required, ["text"])
})

test("Gemini conversion upper-cases types, drops extras, and keeps ask non-blocking", () => {
  assert.deepEqual(upperCaseTypes({ type: "object", additionalProperties: false, properties: { a: { type: "string" } } }), {
    type: "OBJECT",
    properties: { a: { type: "STRING" } },
  })
  const block = geminiToolBlock() as { functionDeclarations: { name: string; behavior: string; parameters: { type: string } }[] }[]
  const declarations = block[0].functionDeclarations
  assert.equal(declarations.length, 5)
  assert.equal(declarations.find((d) => d.name === "ask")?.behavior, "NON_BLOCKING")
  assert.equal(declarations.find((d) => d.name === "look")?.behavior, "BLOCKING")
  for (const declaration of declarations) assert.equal(declaration.parameters.type, "OBJECT")
  // Above minimal thinking Gemini only accepts NON_BLOCKING everywhere.
  const relaxed = geminiToolBlock(VOICE_TOOLS, false) as typeof block
  assert.ok(relaxed[0].functionDeclarations.every((d) => d.behavior === "NON_BLOCKING"))
  assert.deepEqual(geminiToolBlock([]), [])
  assert.match(VOICE_SYSTEM_PROMPT, /silently/)
  assert.match(VOICE_SYSTEM_PROMPT, /no promises|Make no promises/)
})

test("tool calls are pulled from a Gemini message and answered in its shape", async () => {
  const calls = toolCallsFromMessage({
    toolCall: {
      functionCalls: [
        { id: "c1", name: "note", args: { text: "hi" } },
        { name: "ask", args: { question: "what?" } },
        { args: {} },
      ],
    },
  })
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0], { id: "c1", name: "note", args: { text: "hi" } })

  const message = toFunctionResponseMessage(calls[0], { output: { text: "noted 000001" } }) as {
    toolResponse: { functionResponses: { id?: string; name: string; response: Record<string, unknown> }[] }
  }
  assert.equal(message.toolResponse.functionResponses[0].id, "c1")
  assert.equal(message.toolResponse.functionResponses[0].name, "note")
  assert.deepEqual(message.toolResponse.functionResponses[0].response, { text: "noted 000001" })
})

test("note and ask write to the log and return the memory answer", async () => {
  await withLog(async (log) => {
    const deps = { log, browser: fakeBrowser(), desktop: fakeDesktop(), recallQuestion: fakeRecall }
    const noted = await dispatchVoiceTool(deps, { name: "note", args: { text: "we chose retries", kind: "decision" } })
    assert.equal(noted.output.text, "noted 000002")
    const entry = log.get("000002")
    assert.equal(entry?.kind, "decision")
    assert.equal(entry?.source, "voice")
    assert.equal(entry?.text, "we chose retries")

    const asked = await dispatchVoiceTool(deps, { name: "ask", args: { question: "what did we choose?" } })
    assert.match(String(asked.output.text), /retry approach/)
    assert.equal(asked.output.promptTokens, 1234)
    // The spoken ask itself is in the log, as a call and a result.
    assert.ok(log.all().some((e) => e.kind === "tool_call" && e.text.startsWith("ask ")))
    assert.ok(log.all().some((e) => e.kind === "tool_result" && e.text.startsWith("ask ->")))
  })
})

test("open_url and act route to the hands with validated args", async () => {
  await withLog(async (log) => {
    const browser = fakeBrowser()
    const desktop = fakeDesktop()
    const deps = { log, browser, desktop, recallQuestion: fakeRecall }

    const opened = await dispatchVoiceTool(deps, { name: "open_url", args: { url: "https://example.com" } })
    assert.equal(opened.output.text, "https://example.com - Example")
    assert.deepEqual(browser.opened, ["https://example.com"])

    assert.equal((await dispatchVoiceTool(deps, { name: "act", args: { action: "click", x: 10, y: 20, button: "right" } })).output.text, "clicked (10, 20)")
    assert.equal((await dispatchVoiceTool(deps, { name: "act", args: { action: "type", text: "hello" } })).output.text, "typed 5 chars")
    assert.equal((await dispatchVoiceTool(deps, { name: "act", args: { action: "press", key: "Enter" } })).output.text, "pressed Enter")
    assert.equal((await dispatchVoiceTool(deps, { name: "act", args: { action: "hold", key: "shift", ms: 250 } })).output.text, "held shift")
    assert.equal((await dispatchVoiceTool(deps, { name: "act", args: { action: "focus", title: "Code" } })).output.text, 'focused window matching "Code"')
    assert.equal((await dispatchVoiceTool(deps, { name: "act", args: { action: "scroll", x: 1, y: 2, notches: -3 } })).output.text, "scrolled -3 at (1, 2)")
    assert.deepEqual(desktop.acted, [
      "click 10,20 right",
      "type hello",
      "press Enter",
      "hold shift 250",
      "focus Code",
      "scroll 1,2 -3",
    ])
  })
})

test("look captures a screenshot into the log and returns the image beside the output", async () => {
  await withLog(async (log) => {
    const deps = { log, browser: fakeBrowser(), desktop: fakeDesktop(), recallQuestion: fakeRecall }
    const result = await dispatchVoiceTool(deps, { name: "look", args: { target: "screen", question: "what is open?" } })
    assert.match(String(result.output.text), /screenshot captured as log entry/)
    assert.equal(result.output.mimeType, "image/png")
    assert.equal(result.image?.data, PNG.toString("base64"))
    assert.equal(result.image?.mimeType, "image/png")
    const screens = log.all().filter((e) => e.kind === "screen")
    assert.equal(screens.length, 1)
    assert.match(screens[0].text, /what is open/)
    assert.equal(screens[0].blob, `blobs/${screens[0].id}.png`)

    const browserShot = await dispatchVoiceTool(deps, { name: "look", args: { target: "browser" } })
    assert.equal(browserShot.image?.data, PNG.toString("base64"))
  })
})

test("bad calls and refused hands come back as spoken errors, never throws", async () => {
  await withLog(async (log) => {
    const refusingDesktop = fakeDesktop()
    refusingDesktop.click = async () => {
      throw new Error('desktopControl needs permission: set "desktopControl": "always"')
    }
    const deps = { log, browser: fakeBrowser(), desktop: refusingDesktop, recallQuestion: fakeRecall }

    const cases: { name: string; args: Record<string, unknown>; want: RegExp }[] = [
      { name: "wat", args: {}, want: /unknown voice tool/ },
      { name: "open_url", args: { url: "ftp://x" }, want: /not a usable URL/ },
      { name: "open_url", args: {}, want: /missing a usable "url"/ },
      { name: "ask", args: { question: "  " }, want: /missing a usable "question"/ },
      { name: "act", args: { action: "dance" }, want: /"action" must be one of/ },
      { name: "act", args: { action: "click", x: 1 }, want: /missing a usable "y"/ },
      { name: "act", args: { action: "type", text: "" }, want: /missing a usable "text"/ },
      { name: "act", args: { action: "click", x: 1, y: 2 }, want: /needs permission/ },
      { name: "note", args: { text: "x", kind: "secret" }, want: /"kind" must be one of/ },
    ]
    for (const { name, args, want } of cases) {
      const result = await dispatchVoiceTool(deps, { name, args })
      assert.match(String(result.output.error), want, `${name} ${JSON.stringify(args)}`)
      assert.equal(result.image, undefined)
    }
    // Nothing bogus was noted, and every failure still landed in the log.
    assert.equal(log.all().filter((e) => e.kind === "note").length, 0)
    assert.ok(log.all().some((e) => e.kind === "tool_result" && e.text.includes("error:")))
  })
})

test("the core voice engine exposes the same tools through the engine seam", async () => {
  await withLog(async (log) => {
    const engine = createVoiceEngine({ log, browser: fakeBrowser(), desktop: fakeDesktop(), recallQuestion: fakeRecall })
    assert.equal(engine.id, "core")
    assert.deepEqual(
      engine.declarations().map((tool) => tool.name),
      VOICE_TOOLS.map((tool) => tool.name),
    )
    assert.equal(engine.geminiDeclarations().find((d) => d.name === "ask")?.behavior, "NON_BLOCKING")
    assert.equal(engine.geminiToolBlock().length, 1)
    const result = await engine.dispatch({ name: "note", args: { text: "via the engine" } })
    assert.match(String(result.output.text), /^noted /)
  })
})
