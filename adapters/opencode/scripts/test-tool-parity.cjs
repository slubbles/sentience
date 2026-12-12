/**
 * D4 — tool parity. Every tool the Phonic path declares is declared to Gemini,
 * with the matching blocking behaviour, a timeout, a schema Gemini accepts, a
 * handler in state.ts, and result scheduling for background tools.
 * Offline: runs the real gemini.ts against a fake socket.
 * Run with: node scripts/test-tool-parity.cjs
 */
const fs = require("fs")
const path = require("path")
const { root, load, realTools, installFakeSocket, tick, check, assert, finish } = require("./lib-gemini-test.cjs")

;(async () => {
  const { gemini } = await load(["src/voice/gemini.ts"])
  const tools = realTools()
  const names = tools.map((tool) => tool.tool_schema.function.name)
  const source = fs.readFileSync(path.join(root, "src/gui/state.ts"), "utf8")

  function setupFor(thinking) {
    const Socket = installFakeSocket()
    const handle = gemini.startGemini({
      token: "test-token",
      refreshToken: async () => "test-token-2",
      tools,
      thinking,
      search: true,
      handlers: { onAudio() {}, onEvent() {}, onTool: async () => ({ ok: true }) },
    })
    const socket = Socket.instances[0]
    socket.open()
    const setup = socket.messages("setup")[0].setup
    return { handle, socket, setup }
  }

  await check(`state.ts declares ${names.length} tools, all unique`, () => {
    assert(names.length >= 31, `only ${names.length} tools`)
    assert(new Set(names).size === names.length, "duplicate tool names")
  })

  await check("every declared tool has a handler in state.ts handleTool", () => {
    const missing = names.filter(
      (name) => name !== "ask_opencode" && !source.includes(`tool.name === "${name}"`) && !source.includes(`case "${name}"`),
    )
    assert(source.includes('tool.name !== "ask_opencode"'), "ask_opencode fallthrough handler missing")
    assert(missing.length === 0, "no handler for: " + missing.join(", "))
  })

  const minimal = setupFor("minimal")
  const declared = minimal.setup.tools.find((block) => block.functionDeclarations).functionDeclarations
  minimal.handle.end()

  await check("every Phonic tool is declared to Gemini (minimal thinking)", () => {
    const got = declared.map((d) => d.name)
    const missing = names.filter((name) => !got.includes(name))
    const extra = got.filter((name) => !names.includes(name))
    assert(missing.length === 0, "missing: " + missing.join(", "))
    assert(extra.length === 0, "extra: " + extra.join(", "))
  })

  await check("sync tools are BLOCKING; async and background tools NON_BLOCKING", () => {
    const background = new Set(["ask_opencode", "spawn_task", "stay_silent", "remember", "forget"])
    for (const tool of tools) {
      const name = tool.tool_schema.function.name
      const want = tool.execution_mode === "async" || background.has(name) ? "NON_BLOCKING" : "BLOCKING"
      const got = declared.find((d) => d.name === name).behavior
      assert(got === want, `${name}: ${got}, want ${want}`)
    }
  })

  await check("schemas carry no additionalProperties/strict and use upper-case types", () => {
    const text = JSON.stringify(declared)
    assert(!text.includes("additionalProperties"), "additionalProperties left in")
    assert(!text.includes('"strict"'), "strict left in")
    assert(!/"type":"(object|string|number|integer|boolean|array)"/.test(text), "lower-case type left in")
  })

  await check("every tool has a Phonic timeout (1 s to 180 s)", () => {
    for (const tool of tools) {
      const t = tool.tool_call_output_timeout_ms
      assert(typeof t === "number" && t >= 1000 && t <= 180000, `${tool.tool_schema.function.name}: ${t}`)
    }
  })

  await check("Google Search is declared beside the functions when search is on", () => {
    assert(minimal.setup.tools.some((block) => "googleSearch" in block), "googleSearch missing")
  })

  await check("above minimal thinking every tool is NON_BLOCKING (Google's rule)", () => {
    const high = setupFor("high")
    const list = high.setup.tools.find((block) => block.functionDeclarations).functionDeclarations
    high.handle.end()
    assert(list.length === names.length, "count differs")
    assert(list.every((d) => d.behavior === "NON_BLOCKING"), "a BLOCKING tool in high thinking")
  })

  await check("background results carry scheduling; blocking results do not", async () => {
    const { handle, socket } = setupFor("minimal")
    socket.receive({ setupComplete: {} })
    socket.receive({ toolCall: { functionCalls: [
      { id: "a1", name: "ask_opencode", args: { text: "x" } },
      { id: "r1", name: "read_file", args: { path: "README.md" } },
      { id: "s1", name: "remember", args: { text: "x" } },
      { id: "t1", name: "spawn_task", args: { title: "x", prompt: "y" } },
      { id: "q1", name: "stay_silent", args: {} },
      { id: "f1", name: "forget", args: { text: "x" } },
    ] } })
    await tick(20)
    const responses = socket.messages("toolResponse").map((m) => m.toolResponse.functionResponses[0])
    const by = Object.fromEntries(responses.map((r) => [r.id, r.response]))
    handle.end()
    assert(by.a1 && by.a1.scheduling === "WHEN_IDLE", "ask_opencode scheduling " + JSON.stringify(by.a1))
    assert(by.r1 && !("scheduling" in by.r1), "read_file must not carry scheduling")
    assert(by.s1 && by.s1.scheduling === "SILENT", "remember scheduling " + JSON.stringify(by.s1))
    assert(by.t1 && by.t1.scheduling === "WHEN_IDLE", "spawn_task scheduling " + JSON.stringify(by.t1))
    assert(by.q1 && by.q1.scheduling === "SILENT", "stay_silent scheduling " + JSON.stringify(by.q1))
    assert(by.f1 && by.f1.scheduling === "SILENT", "forget scheduling " + JSON.stringify(by.f1))
  })

  finish("tool parity")
})()
