/**
 * Unit tests for the Grok (xAI realtime) engine, src/voice/grok.ts.
 * Offline: the engine runs against lib/fake-xai.cjs, an in-process fake of the
 * xAI realtime WebSocket. No network, no key.
 *
 *   node tests/test-grok-engine.cjs                run everything
 *   node tests/test-grok-engine.cjs --group ptt    only groups whose name contains "ptt"
 *   node tests/test-grok-engine.cjs --json out.json
 *
 * Engine under test: the real grok.ts when present, otherwise the reference mock
 * (see lib/lib-grok-test.cjs). Mock-only passes print "mock", not "ok".
 */
const fs = require("fs")
const path = require("path")
const { spawnSync } = require("child_process")
const T = require("./lib/lib-grok-test.cjs")
const { FakeXai, waitFor } = require("./lib/fake-xai.cjs")
const { tick, assert, eq, feed, frame, FRAME_BYTES } = T

const argv = process.argv.slice(2)
const only = argv.includes("--group") ? argv[argv.indexOf("--group") + 1] : null
const jsonOut = argv.includes("--json") ? argv[argv.indexOf("--json") + 1] : undefined

// Fake secrets: none may ever show up in a log line, an event, or a frame body.
const TOKEN = "xai-client-secret-AAAA1111BBBB2222CCCC3333"
const TOKEN2 = "xai-client-secret-ZZZZ9999YYYY8888XXXX7777"
const FAKE_KEY = "xai-LONGLIVEDKEY-0123456789abcdefghijkl"
process.env.XAI_API_KEY = FAKE_KEY

// Capture everything the engine logs.
const logged = []
for (const name of ["log", "info", "warn", "error", "debug"]) {
  const original = console[name]
  console[name] = (...parts) => {
    const line = parts.map((p) => (typeof p === "string" ? p : safeJson(p))).join(" ")
    if (line.startsWith("[phonic-voice]")) logged.push(line)
    else original.apply(console, parts)
  }
}
function safeJson(v) {
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}

const everyXai = []
const everyEvents = []
let engine, tools

function ctx(extra = {}, onTool = async () => ({ ok: true }), xaiOpts = {}) {
  const xai = new FakeXai(xaiOpts).install()
  everyXai.push(xai)
  const events = []
  const audio = []
  const calls = []
  let tokenSeq = 0
  const handle = engine.startGrok({
    token: TOKEN,
    refreshToken: async () => (tokenSeq++ === 0 ? TOKEN2 : TOKEN2 + "-" + tokenSeq),
    systemPrompt: "SYSTEM PROMPT",
    tools,
    handlers: {
      onAudio: (b) => audio.push(b),
      onEvent: (e) => {
        events.push(e)
        everyEvents.push(e)
      },
      onTool: (c) => {
        calls.push(c)
        return onTool(c)
      },
    },
    ...extra,
  })
  const c = {
    xai,
    handle,
    events,
    audio,
    calls,
    s: () => xai.sockets[xai.sockets.length - 1],
    phases: () => events.filter((e) => e.type === "phase").map((e) => e.phase),
    activities: () => events.filter((e) => e.type === "activity").map((e) => e.activity),
    failures: () => events.filter((e) => e.type === "failure").map((e) => e.failure),
    transcripts: () => events.filter((e) => e.type === "transcript").map((e) => e.transcript),
    async socket0() {
      return waitFor(() => xai.sockets[0], 1000, "first socket")
    },
    async live() {
      await waitFor(() => c.phases().includes("live"), 2000, "phase live")
      return c.s()
    },
    done() {
      try {
        handle.end()
      } catch {}
      xai.uninstall()
    },
  }
  return c
}

/** Runs one scenario with automatic cleanup. */
function test(group, name, fn, opts = {}) {
  tests.push({ group, name, fn, opts })
}
const tests = []
const blockingTool = (c) => c.calls.length
const toolList = () => tools.map(T.toolName)
const textOf = (item) => (item.content || []).map((x) => x.text || "").join("")
const hasSecret = (s) => [TOKEN, TOKEN2, FAKE_KEY].some((x) => s.includes(x))
async function modelCalls(c, calls, rid = "r-call") {
  const s = c.s()
  s.responseCreated(rid)
  for (const [id, name, args] of calls) s.functionCall(rid, id, name, args)
  return rid
}
function deepHas(obj, key) {
  if (Array.isArray(obj)) return obj.some((x) => deepHas(x, key))
  if (obj && typeof obj === "object") return key in obj || Object.values(obj).some((x) => deepHas(x, key))
  return false
}

// ======================================================================
// session.update, URL, auth header
// ======================================================================
test("session", "session.update (ptt): voice, instructions, null turn_detection, rates, transcription, resumption, 31 tools without strict", async () => {
  const c = ctx()
  const s = await c.socket0()
  await waitFor(() => s.of("session.update").length > 0, 1000, "session.update")
  assert(s.sent[0].type === "session.update", "first client frame was " + s.sent[0].type)
  const u = s.session
  eq(u.voice, "eve", "default voice")
  assert(String(u.instructions).includes("SYSTEM PROMPT"), "instructions missing the system prompt")
  assert("turn_detection" in u && u.turn_detection === null, "ptt must send turn_detection: null, got " + JSON.stringify(u.turn_detection))
  eq(u.audio.input.format, { type: "audio/pcm", rate: 16000 }, "input format")
  eq(u.audio.output.format, { type: "audio/pcm", rate: 24000 }, "output format")
  eq(u.audio.input.transcription.model, "grok-transcribe", "transcription model")
  eq(u.resumption.enabled, true, "resumption")
  assert(Array.isArray(u.tools) && u.tools.length === 31, "tools: " + (u.tools && u.tools.length))
  for (const t of u.tools) {
    assert(t.type === "function" && t.name && t.description !== undefined && t.parameters && typeof t.parameters === "object", "bad tool " + JSON.stringify(t).slice(0, 80))
    assert(!("function" in t), "tool " + t.name + " is nested under .function (xAI wants a flat function tool)")
  }
  assert(!deepHas(u.tools, "strict"), "a tool still carries `strict`")
  eq(u.tools.map((t) => t.name).sort(), toolList().sort(), "tool names")
  c.done()
})
test("session", "session.update (vad): server_vad; custom voice and 24 kHz input rate are honoured", async () => {
  const c = ctx({ turnMode: "vad", voice: "rex", inputRate: 24000 })
  const s = await c.socket0()
  await waitFor(() => s.session, 1000, "session.update")
  eq(s.session.turn_detection, { type: "server_vad" }, "turn_detection")
  eq(s.session.voice, "rex", "voice")
  eq(s.session.audio.input.format, { type: "audio/pcm", rate: 24000 }, "input format")
  eq(s.session.audio.output.format.rate, 24000, "output rate")
  c.done()
})
test("session", "connects to wss://api.x.ai/v1/realtime?model=grok-voice-latest with the xai-client-secret subprotocol; token never in the URL", async () => {
  const c = ctx()
  const s = await c.socket0()
  const u = new URL(s.url.replace(/^ws/, "http"))
  assert(s.url.startsWith("wss://api.x.ai/v1/realtime"), "url " + s.url)
  eq(u.searchParams.get("model"), "grok-voice-latest", "model param")
  eq(s.protocols, ["xai-client-secret." + TOKEN], "protocols")
  assert(!s.url.includes(TOKEN) && !s.url.includes("api_key") && !s.url.includes("Authorization"), "secret in the URL")
  assert(!u.searchParams.has("conversation_id"), "fresh call must not carry conversation_id")
  c.done()
})
test("session", "model option and resumeConversationId end up in the URL", async () => {
  const c = ctx({ model: "grok-voice-3.0", resumeConversationId: "conv-abc" })
  const s = await c.socket0()
  const u = new URL(s.url.replace(/^ws/, "http"))
  eq(u.searchParams.get("model"), "grok-voice-3.0", "model")
  eq(u.searchParams.get("conversation_id"), "conv-abc", "conversation_id")
  c.done()
})
test("session", "phase: connecting first, live only after session.updated, never on socket open alone", async () => {
  const c = ctx({}, undefined, { autoSession: false })
  const s = await c.socket0()
  await waitFor(() => s.readyState === 1, 1000, "open")
  await tick(60)
  eq(c.phases(), ["connecting"], "phases before session.updated")
  s.emit({ type: "session.updated", session: {} })
  await waitFor(() => c.phases().includes("live"), 1000, "live")
  eq(c.phases(), ["connecting", "live"], "phases")
  c.done()
})
test("session", "the handle has no endTurn (state.ts runs the Gemini quiet-backstop whenever `endTurn` exists) and the documented methods exist", async () => {
  const c = ctx()
  assert(!("endTurn" in c.handle), "handle.endTurn must not exist")
  for (const m of ["sendAudio", "pttPress", "pttRelease", "holding", "say", "announce", "note", "bargeIn", "replyId", "mute", "applyVoice", "conversationId", "resumeHandle", "end"]) {
    assert(typeof c.handle[m] === "function", "missing handle." + m)
  }
  assert(c.handle.resumeHandle() === null, "resumeHandle must be null")
  c.done()
})
test("session", "conversationId() reports the id from conversation.created", async () => {
  const c = ctx()
  await c.live()
  eq(c.handle.conversationId(), "conv-1", "conversation id")
  c.done()
})

// ======================================================================
// push to talk
// ======================================================================
test("ptt", "press -> append(s) -> release -> commit then response.create; the 250 ms pre-roll then every held byte, in order", async () => {
  const c = ctx()
  const s = await c.live()
  const before = await feed(c.handle, 400, 1)
  await tick(30)
  eq(s.of("input_audio_buffer.append").length, 0, "appends while not held")
  c.handle.pttPress()
  assert(c.handle.holding() === true, "holding() false after press")
  const fed = await feed(c.handle, 600, 50)
  c.handle.pttRelease()
  assert(c.handle.holding() === false, "holding() true after release")
  await waitFor(() => s.of("response.create").length === 1, 1000, "response.create")
  const types = s.types()
  const iClear = types.indexOf("input_audio_buffer.clear")
  const iFirstAppend = types.indexOf("input_audio_buffer.append")
  const iLastAppend = types.lastIndexOf("input_audio_buffer.append")
  const iCommit = types.indexOf("input_audio_buffer.commit")
  const iCreate = types.indexOf("response.create")
  assert(iClear >= 0 && iClear < iFirstAppend, "press must clear the buffer before the first append")
  assert(iCommit > iLastAppend, "commit before the last append (audio would be lost)")
  assert(iCreate > iCommit, "response.create must follow commit")
  eq(s.of("input_audio_buffer.commit").length, 1, "commits")
  const preRoll = before.subarray(before.length - 13 * FRAME_BYTES)
  assert(s.appended().equals(Buffer.concat([preRoll, fed])), `appended ${s.appended().length} bytes, expected ${preRoll.length + fed.length} (pre-roll ${preRoll.length})`)
  c.done()
})


test("ptt", "audio is batched (about 100 ms per append, never over ~200 ms) and sent as base64 of the raw PCM", async () => {
  const c = ctx()
  const s = await c.live()
  c.handle.pttPress()
  await feed(c.handle, 1000, 1) // 50 frames
  c.handle.pttRelease()
  await waitFor(() => s.of("response.create").length === 1, 1000, "response.create")
  const appends = s.of("input_audio_buffer.append")
  assert(appends.length < 50, `${appends.length} appends for 50 frames: not batched`)
  for (const a of appends) {
    const n = Buffer.from(a.audio, "base64").length
    assert(n <= 16000 * 2 * 0.2 + 1, `an append carries ${n} bytes (> 200 ms)`)
    assert(typeof a.audio === "string" && a.audio.length > 0, "append has no `audio` string")
  }
  c.done()
})
test("ptt", "nothing is appended while the key is not held, before or after a turn", async () => {
  const c = ctx()
  const s = await c.live()
  await feed(c.handle, 100)
  c.handle.pttPress()
  await feed(c.handle, 300)
  c.handle.pttRelease()
  await waitFor(() => s.of("response.create").length === 1, 1000, "response.create")
  const before = s.of("input_audio_buffer.append").length
  await feed(c.handle, 300)
  await tick(150)
  eq(s.of("input_audio_buffer.append").length, before, "appends after release")
  c.done()
})
test("ptt", "a short hold (< 100 ms of audio) sends no commit and no response.create, and clears the buffer", async () => {
  const c = ctx()
  const s = await c.live()
  c.handle.pttPress()
  await feed(c.handle, 60) // 3 frames = 60 ms
  c.handle.pttRelease()
  await tick(150)
  eq(s.of("input_audio_buffer.commit").length, 0, "commits")
  eq(s.of("response.create").length, 0, "response.create")
  assert(s.of("input_audio_buffer.clear").length >= 1, "no input_audio_buffer.clear for the discarded hold")
  assert(c.handle.holding() === false, "still holding")
  c.done()
})
test("ptt", "pttRelease without a press is a no-op", async () => {
  const c = ctx()
  const s = await c.live()
  const before = s.sent.length
  c.handle.pttRelease()
  await tick(50)
  eq(s.sent.length, before, "frames sent by a stray release")
  c.done()
})
test("ptt", "a press while a response is active does not start the next turn's response until released (no response.create on press)", async () => {
  const c = ctx()
  const s = await c.live()
  c.handle.pttPress()
  await tick(30)
  eq(s.of("response.create").length, 0, "response.create on press")
  eq(s.of("input_audio_buffer.commit").length, 0, "commit on press")
  c.done()
})

// ======================================================================
// output audio, transcripts, activity
// ======================================================================
test("output", "response.output_audio.delta chunks go to onAudio untouched and in order; activity speaking then quiet on response.done", async () => {
  const c = ctx()
  const s = await c.live()
  s.responseCreated("r1")
  s.audio("r1", "QUFB")
  s.audio("r1", "QkJC")
  s.audio("r1", "Q0ND")
  eq(c.audio, ["QUFB", "QkJC", "Q0ND"], "audio")
  assert(c.activities().includes("speaking"), "no speaking activity")
  s.responseDone("r1")
  assert(c.activities().pop() === "quiet", "last activity " + c.activities().pop())
  c.done()
})
test("output", "assistant transcript: deltas accumulate (final:false), .done is final:true with the full text", async () => {
  const c = ctx()
  const s = await c.live()
  s.responseCreated("r1")
  s.say("r1", "Hello")
  s.say("r1", " there")
  const partial = c.transcripts().filter((t) => t.role === "assistant" && !t.final)
  assert(partial.length >= 1 && partial[partial.length - 1].text.trim() === "Hello there", "partial " + JSON.stringify(partial))
  s.sayDone("r1", "Hello there")
  const fin = c.transcripts().filter((t) => t.role === "assistant" && t.final)
  eq(fin.map((t) => t.text), ["Hello there"], "final assistant transcripts")
  c.done()
})
test("output", "user transcript: ...transcription.updated is cumulative (final:false), ...completed is final:true", async () => {
  const c = ctx()
  const s = await c.live()
  s.emit({ type: "conversation.item.input_audio_transcription.updated", item_id: "u1", transcript: "list the" })
  s.emit({ type: "conversation.item.input_audio_transcription.updated", item_id: "u1", transcript: "list the files" })
  const partial = c.transcripts().filter((t) => t.role === "user" && !t.final)
  eq(partial.map((t) => t.text), ["list the", "list the files"], "partials replace, not append")
  s.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "list the files" })
  eq(c.transcripts().filter((t) => t.role === "user" && t.final).map((t) => t.text), ["list the files"], "final user transcript")
  c.done()
}, { note: "`.completed` is named in INTERFACE.md; the xAI page documents only `.updated`." })
test("output", "replyId() changes when a new response starts speaking, not on every chunk", async () => {
  const c = ctx()
  const s = await c.live()
  const a = c.handle.replyId()
  s.responseCreated("r1")
  s.audio("r1", "QUFB")
  const b = c.handle.replyId()
  s.audio("r1", "QUFB")
  eq(c.handle.replyId(), b, "replyId within one response")
  s.responseDone("r1")
  s.responseCreated("r2")
  s.audio("r2", "QUFB")
  assert(b !== a && c.handle.replyId() !== b, `replyIds ${a},${b},${c.handle.replyId()}`)
  c.done()
})

// ======================================================================
// tools
// ======================================================================
test("tools", "blocking tool: onTool gets {id,name,parameters}; no output and no response.create until it returns; then output (JSON string) and exactly one response.create after response.done", async () => {
  let release
  const c = ctx({}, () => new Promise((r) => (release = r)))
  const s = await c.live()
  await modelCalls(c, [["call-1", "read_file", { path: "README.md" }]])
  await waitFor(() => c.calls.length === 1, 1000, "onTool")
  eq(c.calls[0], { id: "call-1", name: "read_file", parameters: { path: "README.md" } }, "tool call")
  s.responseDone("r-call")
  await tick(120)
  eq(s.outputs().length, 0, "function_call_output before the tool finished")
  eq(s.of("response.create").length, 0, "response.create before the tool finished")
  release({ text: "hello" })
  await waitFor(() => s.of("response.create").length === 1, 1000, "response.create")
  const out = s.outputs()
  eq(out.length, 1, "outputs")
  eq(out[0].item.call_id, "call-1", "call_id")
  assert(typeof out[0].item.output === "string", "output must be a string")
  eq(JSON.parse(out[0].item.output), { text: "hello" }, "output payload")
  assert(s.sent.indexOf(out[0]) < s.sent.indexOf(s.of("response.create")[0]), "response.create before the output")
  await tick(100)
  eq(s.of("response.create").length, 1, "response.create count")
  c.done()
})
test("tools", "blocking tool: while it runs the engine says nothing (no audio, no spoken line, no response.create); an announce() waits for it", async () => {
  let release
  const c = ctx({}, () => new Promise((r) => (release = r)))
  const s = await c.live()
  await modelCalls(c, [["call-1", "run_command", { command: "git status" }]])
  s.responseDone("r-call")
  await waitFor(() => c.calls.length === 1, 1000, "onTool")
  const mark = s.sent.length
  assert(c.handle.announce("Still working on it.") === true, "announce refused")
  await tick(200)
  const during = s.sent.slice(mark).filter((e) => e.type === "response.create" || (e.type === "conversation.item.create" && e.item.type !== "function_call_output"))
  eq(during.map((e) => e.type), [], "frames while a blocking tool ran")
  eq(c.audio.length, 0, "audio during the tool")
  release({ ok: true })
  await waitFor(() => s.of("response.create").length === 1, 1000, "response.create")
  s.reply("r-after", { chunks: ["QUFB"], text: "done" })
  await waitFor(() => s.of("response.create").some((e) => JSON.stringify(e).includes("Still working on it.")), 2000, "announce delivered after the tool's turn")
  c.done()
})


test("tools", "tool finishing BEFORE response.done: output is sent, response.create waits for response.done", async () => {
  const c = ctx({}, async () => ({ n: 1 }))
  const s = await c.live()
  await modelCalls(c, [["call-1", "read_file", {}]])
  await waitFor(() => s.outputs().length === 1, 1000, "output")
  await tick(100)
  eq(s.of("response.create").length, 0, "response.create before response.done")
  s.responseDone("r-call")
  await waitFor(() => s.of("response.create").length === 1, 1000, "response.create after response.done")
  c.done()
})
test("tools", "two parallel calls in one response: both outputs first, then ONE response.create", async () => {
  const gates = {}
  const c = ctx({}, (call) => new Promise((r) => (gates[call.id] = r)))
  const s = await c.live()
  await modelCalls(c, [["a", "read_file", {}], ["b", "run_command", {}]])
  s.responseDone("r-call")
  await waitFor(() => c.calls.length === 2, 1000, "both onTool calls")
  gates.a({ x: 1 })
  await waitFor(() => s.outputs().length === 1, 1000, "first output")
  await tick(120)
  eq(s.of("response.create").length, 0, "response.create after only one of two outputs")
  gates.b({ y: 2 })
  await waitFor(() => s.of("response.create").length >= 1, 1000, "response.create")
  await tick(120)
  eq(s.of("response.create").length, 1, "response.create count")
  eq(s.outputs().map((o) => o.item.call_id).sort(), ["a", "b"], "output ids")
  const lastOut = Math.max(...s.outputs().map((o) => s.sent.indexOf(o)))
  assert(s.sent.indexOf(s.of("response.create")[0]) > lastOut, "response.create before the last output")
  c.done()
})
test("tools", "a repeated call_id runs the tool once and answers once", async () => {
  const c = ctx({}, async () => ({ ok: 1 }))
  const s = await c.live()
  await modelCalls(c, [["dup-1", "read_file", {}], ["dup-1", "read_file", {}]])
  s.responseDone("r-call")
  await waitFor(() => s.outputs().length >= 1, 1000, "output")
  await tick(150)
  s.responseCreated("r-again")
  s.functionCall("r-again", "dup-1", "read_file", {})
  s.responseDone("r-again")
  await tick(150)
  eq(c.calls.length, 1, "onTool calls")
  eq(s.outputs().filter((o) => o.item.call_id === "dup-1").length, 1, "outputs for dup-1")
  c.done()
})
test("tools", "per-tool timeout: a hung tool is answered with the 'took too long' text at its own limit, not before", async () => {
  const list = T.withTimeouts(tools, { read_file: 1000 })
  const c = ctx({ tools: list }, () => new Promise(() => {}))
  const s = await c.live()
  const t0 = Date.now()
  await modelCalls(c, [["slow-1", "read_file", {}]])
  s.responseDone("r-call")
  await waitFor(() => s.outputs().length === 1, 4000, "timeout output")
  const took = Date.now() - t0
  assert(String(s.outputs()[0].item.output).includes("That took too long. Tell the user to try again."), "output: " + s.outputs()[0].item.output)
  assert(took >= 850 && took < 2500, `timed out after ${took} ms, wanted about 1000`)
  await waitFor(() => s.of("response.create").length === 1, 1000, "response.create after the timeout")
  c.done()
})
test("tools", "timeouts are per tool: a 1 s tool times out while a 3 s tool is still waiting", async () => {
  const list = T.withTimeouts(tools, { read_file: 1000, run_command: 3000 })
  const c = ctx({ tools: list }, () => new Promise(() => {}))
  const s = await c.live()
  await modelCalls(c, [["fast", "read_file", {}], ["slow", "run_command", {}]])
  s.responseDone("r-call")
  await waitFor(() => s.outputs().length === 1, 3000, "first timeout")
  eq(s.outputs()[0].item.call_id, "fast", "which tool timed out first")
  await tick(200)
  eq(s.outputs().length, 1, "the slow tool answered too early")
  await waitFor(() => s.outputs().length === 2, 4000, "second timeout")
  c.done()
})
test("tools", "timeouts are clamped to 1 s..180 s (a 50 ms setting does not time out in 50 ms)", async () => {
  const list = T.withTimeouts(tools, { read_file: 50 })
  const c = ctx({ tools: list }, () => new Promise(() => {}))
  const s = await c.live()
  const t0 = Date.now()
  await modelCalls(c, [["clamp", "read_file", {}]])
  s.responseDone("r-call")
  await waitFor(() => s.outputs().length === 1, 3000, "timeout output")
  assert(Date.now() - t0 >= 850, `answered after ${Date.now() - t0} ms; the minimum is 1000`)
  c.done()
})
test("tools", "a tool that throws is answered with 'The tool failed. Tell the user it did not work.' and the turn continues", async () => {
  const c = ctx({}, async () => {
    throw new Error("boom " + FAKE_KEY)
  })
  const s = await c.live()
  await modelCalls(c, [["bad", "read_file", {}]])
  s.responseDone("r-call")
  await waitFor(() => s.of("response.create").length === 1, 2000, "response.create")
  const text = String(s.outputs()[0].item.output)
  assert(text.includes("The tool failed. Tell the user it did not work."), "output " + text)
  assert(!text.includes("boom"), "the thrown message leaked to the model")
  c.done()
})
test("tools", "bad JSON in the call arguments still gets an answer (tool failed or empty args), never a hang", async () => {
  const c = ctx({}, async () => ({ ok: 1 }))
  const s = await c.live()
  s.responseCreated("r-bad")
  s.functionCall("r-bad", "junk", "read_file", "{not json")
  s.responseDone("r-bad")
  await waitFor(() => s.outputs().length === 1, 2000, "an output for the bad call")
  eq(s.outputs()[0].item.call_id, "junk", "call_id")
  c.done()
})
test("tools", "background tool ask_opencode: no ack item; the conversation carries on; the real result goes back as its own function_call_output + response.create, only when idle", async () => {
  let release
  const c = ctx({}, () => new Promise((r) => (release = r)))
  const s = await c.live()
  await modelCalls(c, [["bg-1", "ask_opencode", { text: "what changed?" }]])
  s.responseDone("r-call")
  await tick(150)
  eq(s.outputs().length, 0, "an output before the work finished")
  eq(s.of("response.create").length, 0, "response.create for a background call")
  s.responseCreated("r-talk")
  s.audio("r-talk", "QUFB")
  release({ text: "THE-ANSWER-42" })
  await tick(150)
  eq(s.outputs().length, 0, "result delivered while the model was still speaking")
  s.responseDone("r-talk")
  await waitFor(() => s.outputs().length === 1, 1000, "result delivered once idle")
  eq(s.outputs()[0].item.call_id, "bg-1", "call_id")
  assert(s.outputs()[0].item.output.includes("THE-ANSWER-42"), "output text")
  await waitFor(() => s.of("response.create").length === 1, 1000, "response.create after the result")
  assert(s.sent.indexOf(s.of("response.create")[0]) > s.sent.indexOf(s.outputs()[0]), "response.create before the output")
  eq(s.items("message").length, 0, "billed message items")
  c.done()
})


test("tools", "background tool result is held while the caller is holding push-to-talk", async () => {
  let release
  const c = ctx({}, () => new Promise((r) => (release = r)))
  const s = await c.live()
  await modelCalls(c, [["bg-2", "spawn_task", { text: "run the tests" }]])
  s.responseDone("r-call")
  await tick(50)
  c.handle.pttPress()
  await feed(c.handle, 300)
  release({ text: "TESTS-PASSED-7" })
  await tick(200)
  eq(s.outputs().length, 0, "result delivered over the caller's turn")
  c.handle.pttRelease()
  await waitFor(() => s.of("input_audio_buffer.commit").length === 1, 1000, "commit")
  s.reply("r-user", { chunks: ["QUFB"], text: "Sure." })
  await waitFor(() => s.outputs().some((o) => o.item.output.includes("TESTS-PASSED-7")), 1500, "result delivered after the caller's turn")
  c.done()
})


test("tools", "SILENT tools (remember, forget, stay_silent) never trigger a spoken response", async () => {
  const c = ctx({}, async (call) => ({ saved: "SILENT-RESULT-" + call.name }))
  const s = await c.live()
  await modelCalls(c, [["s-1", "remember", { fact: "x" }]])
  s.responseDone("r-call")
  await waitFor(() => s.outputs().some((o) => o.item.call_id === "s-1"), 1000, "function_call_output")
  await waitFor(() => JSON.stringify(s.sent).includes("SILENT-RESULT-remember"), 1000, "the real result reaches the model as context")
  await tick(250)
  eq(s.of("response.create").length, 0, "response.create after a SILENT tool")
  c.done()
}, { note: "INTERFACE.md: 'SILENT tools get the real output and no response.create'." })

// ======================================================================
// barge-in
// ======================================================================
test("barge-in", "pressing PTT while Grok speaks: response.cancel, playback-stop signal (activity user), buffer clear, and stale audio never reaches onAudio", async () => {
  const c = ctx()
  const s = await c.live()
  s.responseCreated("r1")
  s.audio("r1", "QUFB")
  s.audio("r1", "QkJC")
  eq(c.audio.length, 2, "audio before the press")
  c.handle.pttPress()
  const types = s.types()
  const iCancel = types.indexOf("response.cancel")
  assert(iCancel >= 0, "no response.cancel on a press during speech")
  assert(types.indexOf("input_audio_buffer.clear") > iCancel, "buffer clear must follow the cancel")
  assert(c.activities().pop() === "user", "activity after press: " + c.activities().pop() + " (the window flushes its player on 'user')")
  // The server keeps streaming the cancelled response for a moment.
  s.audio("r1", "U1RBTEU=")
  s.audio("r1", "U1RBTEU=")
  eq(c.audio, ["QUFB", "QkJC"], "stale audio was played")
  s.responseDone("r1", "cancelled")
  // The next response is a new reply and plays normally.
  const before = c.handle.replyId()
  s.reply("r2", { chunks: ["TkVX"], text: "new" })
  eq(c.audio, ["QUFB", "QkJC", "TkVX"], "audio of the next response")
  assert(c.handle.replyId() !== before, "replyId did not change for the new response")
  c.done()
})
test("barge-in", "press while a response is active but silent (thinking) also cancels it", async () => {
  const c = ctx()
  const s = await c.live()
  s.responseCreated("r1")
  c.handle.pttPress()
  assert(s.of("response.cancel").length === 1, "response.cancel count " + s.of("response.cancel").length)
  s.audio("r1", "U1RBTEU=")
  eq(c.audio, [], "audio from a cancelled response")
  c.done()
})
test("barge-in", "press while idle does NOT send response.cancel", async () => {
  const c = ctx()
  const s = await c.live()
  s.reply("r1", { chunks: ["QUFB"] }) // finished
  c.handle.pttPress()
  await tick(50)
  eq(s.of("response.cancel").length, 0, "response.cancel while idle")
  c.done()
})
test("barge-in", "bargeIn(): true while a response plays (sends response.cancel once), false when there is nothing to cancel", async () => {
  const c = ctx()
  const s = await c.live()
  assert(c.handle.bargeIn() === false, "true while idle")
  s.responseCreated("r1")
  s.audio("r1", "QUFB")
  assert(c.handle.bargeIn() === true, "false while speaking")
  assert(c.handle.bargeIn() === false, "second bargeIn() should find nothing to cancel")
  eq(s.of("response.cancel").length, 1, "response.cancel count")
  s.audio("r1", "U1RBTEU=")
  eq(c.audio, ["QUFB"], "stale audio after bargeIn()")
  c.done()
})
test("barge-in", "a tool call that arrives from a response the caller just cancelled is still answered (the conversation must not keep an unanswered call)", async () => {
  const c = ctx({}, async () => ({ ok: 1 }))
  const s = await c.live()
  s.responseCreated("r1")
  s.audio("r1", "QUFB")
  c.handle.pttPress()
  s.functionCall("r1", "ghost", "read_file", {})
  await waitFor(() => s.outputs().some((o) => o.item.call_id === "ghost"), 1500, "an output for the late call")
  c.done()
}, { note: "ASSUMPTION: INTERFACE.md is silent on late calls of a cancelled response." })
test("barge-in", "a blocking tool that finishes while the caller holds push-to-talk must not make Grok speak mid-turn: one response.create, after release", async () => {
  let release
  const c = ctx({}, () => new Promise((r) => (release = r)))
  const s = await c.live()
  await modelCalls(c, [["held-1", "run_command", { command: "ls" }]])
  s.responseDone("r-call")
  await waitFor(() => c.calls.length === 1, 1000, "onTool")
  c.handle.pttPress() // the caller starts talking while the tool is still running
  await feed(c.handle, 400)
  release({ out: "x" })
  await waitFor(() => s.outputs().length === 1, 1000, "output")
  await tick(200)
  eq(s.of("response.create").length, 0, "response.create while the caller was still holding the key")
  c.handle.pttRelease()
  await waitFor(() => s.of("input_audio_buffer.commit").length === 1, 1000, "commit")
  await tick(200)
  eq(s.of("response.create").length, 1, "response.create count after release (the turn's own one only)")
  c.done()
}, { note: "ASSUMPTION (design): a late tool result should not interrupt the caller's own turn." })
test("barge-in", "server_vad: speech_started during a reply -> activity user, later deltas dropped, NO response.cancel (automatic in VAD mode); speech_stopped -> thinking", async () => {
  const c = ctx({ turnMode: "vad" })
  const s = await c.live()
  s.responseCreated("r1")
  s.audio("r1", "QUFB")
  s.emit({ type: "input_audio_buffer.speech_started", item_id: "u1" })
  eq(s.of("response.cancel").length, 0, "response.cancel in VAD mode")
  assert(c.activities().pop() === "user", "activity " + c.activities().pop())
  s.audio("r1", "U1RBTEU=")
  eq(c.audio, ["QUFB"], "audio after speech_started")
  s.emit({ type: "input_audio_buffer.speech_stopped", item_id: "u1" })
  assert(c.activities().pop() === "thinking", "activity after speech_stopped " + c.activities().pop())
  c.done()
})


test("barge-in", "server_vad: speech_started while idle -> activity user, NO response.cancel", async () => {
  const c = ctx({ turnMode: "vad" })
  const s = await c.live()
  s.emit({ type: "input_audio_buffer.speech_started", item_id: "u1" })
  assert(c.activities().pop() === "user", "activity")
  eq(s.of("response.cancel").length, 0, "response.cancel while idle")
  c.done()
})
test("vad", "server_vad: mic frames stream continuously (batched), engine never sends commit or response.create itself; mute() stops them", async () => {
  const c = ctx({ turnMode: "vad" })
  const s = await c.live()
  const fed = await feed(c.handle, 600, 1)
  await tick(60)
  c.handle.mute(true)
  await feed(c.handle, 300, 200)
  c.handle.mute(false)
  await tick(60)
  assert(s.appended().length >= fed.length - 3200 && s.appended().length <= fed.length, `appended ${s.appended().length} of ${fed.length} bytes (unbatched tail may wait)`)
  assert(s.appended().subarray(0, fed.length - 3200).equals(fed.subarray(0, fed.length - 3200)), "bytes out of order")
  eq(s.of("input_audio_buffer.commit").length + s.of("response.create").length, 0, "client commit/response.create in vad mode")
  assert(!Buffer.from(s.appended()).includes(Buffer.alloc(FRAME_BYTES, 200)), "muted audio leaked")
  c.done()
}, { note: "mute() semantics are an ASSUMPTION (INTERFACE.md lists mute(muted) with no detail)." })

// ======================================================================
// say / note / announce / greeting
// ======================================================================
test("say", "say(text): a user input_text message, then response.create", async () => {
  const c = ctx()
  const s = await c.live()
  c.handle.say("open the readme")
  const msg = s.items("message").find((e) => textOf(e.item) === "open the readme")
  assert(msg && msg.item.role === "user" && msg.item.content[0].type === "input_text", "no user input_text message: " + JSON.stringify(s.sent.slice(-3)))
  assert(s.sent.indexOf(s.of("response.create")[0]) > s.sent.indexOf(msg), "response.create must follow the message")
  c.done()
})
test("say", "note(): context goes into the session instructions (session.update), never a billed item, never a reply", async () => {
  const c = ctx()
  const s = await c.live()
  s.responseCreated("r1")
  s.audio("r1", "QUFB")
  c.handle.note("The build finished.")
  await waitFor(() => s.of("session.update").some((e) => String(e.session.instructions).includes("The build finished.")), 1000, "instructions with the note")
  const u = s.of("session.update").pop()
  assert(String(u.session.instructions).includes("SYSTEM PROMPT"), "the note replaced the system prompt")
  s.responseDone("r1")
  await tick(100)
  eq(s.items("message").length, 0, "billed message items")
  eq(s.of("response.create").length, 0, "note must not trigger a response")
  c.done()
})


test("say", "announce(): one response.create whose instructions carry the line (no billed item); held while Grok is speaking, sent when it ends", async () => {
  const c = ctx()
  const s = await c.live()
  assert(c.handle.announce("Tests passed.") === true, "announce returned false while idle")
  const creates = () => s.of("response.create").filter((e) => e.response && String(e.response.instructions).includes("say exactly"))
  eq(creates().length, 1, "announce response.create count")
  assert(creates()[0].response.instructions.includes('"Tests passed."'), "line missing")
  assert(creates()[0].response.instructions.includes("SYSTEM PROMPT"), "the per-response override dropped the system prompt")
  eq(s.forceMessages().length + s.items("message").length, 0, "billed items")
  s.reply("r8", { chunks: ["QUFB"], text: "Tests passed." })
  s.responseCreated("r9")
  s.audio("r9", "QUFB")
  assert(c.handle.announce("Second line.") === true, "announce refused while speaking")
  await tick(60)
  eq(creates().length, 1, "spoke over a reply")
  s.responseDone("r9")
  await waitFor(() => creates().length === 2, 1500, "queued announce")
  assert(creates()[1].response.instructions.includes('"Second line."'), "queued text")
  c.done()
}, { note: "The 30 s cap on held narration is not tested (too slow)." })


test("say", "announce() is held while the caller holds push-to-talk", async () => {
  const c = ctx()
  const s = await c.live()
  c.handle.pttPress()
  c.handle.announce("Hold on.")
  await tick(100)
  eq(s.forceMessages().length, 0, "narration over the caller's turn")
  c.done()
})
test("greeting", "greeting is spoken once, through one response.create carrying the line (no billed item), on the first live session", async () => {
  const c = ctx({ greeting: "Voice connected. What are we working on?" })
  const s = await c.live()
  const greets = () => s.of("response.create").filter((e) => e.response && String(e.response.instructions).includes("Voice connected. What are we working on?"))
  await waitFor(() => greets().length === 1, 1000, "greeting")
  await tick(100)
  eq(greets().length, 1, "greeted more than once")
  eq(s.forceMessages().length + s.items("message").length, 0, "billed items")
  c.done()
})


test("greeting", "no greeting when resuming a conversation", async () => {
  const c = ctx({ greeting: "hello", resumeConversationId: "conv-old" })
  const s = await c.live()
  await tick(150)
  eq(s.forceMessages().length, 0, "greeted on resume")
  c.done()
})

// ======================================================================
// reconnect, failures
// ======================================================================
test("rejoin", "after a drop: reconnecting, new socket with &conversation_id=<id>, a FRESH token, session.update again with resumption; history NOT re-sent, no second greeting", async () => {
  const c = ctx({ greeting: "Hello.", recap: () => "RECAP: we were reading the README." })
  const s0 = await c.live()
  await waitFor(() => s0.of("response.create").length === 1, 1000, "greeting")
  s0.reply("r1", { chunks: ["QUFB"], text: "hi" })
  s0.serverClose(1011, "service unavailable")
  await waitFor(() => c.phases().includes("reconnecting"), 1000, "reconnecting")
  const s1 = await waitFor(() => c.xai.sockets[1], 4000, "second socket")
  const u = new URL(s1.url.replace(/^ws/, "http"))
  eq(u.searchParams.get("conversation_id"), "conv-1", "conversation_id on rejoin")
  eq(u.searchParams.get("model"), "grok-voice-latest", "model on rejoin")
  eq(s1.protocols, ["xai-client-secret." + TOKEN2], "rejoin must use a freshly minted token")
  await waitFor(() => s1.session, 2000, "session.update on rejoin")
  assert(s1.session.resumption && s1.session.resumption.enabled === true, "resumption not re-enabled")
  await waitFor(() => c.phases().filter((p) => p === "live").length === 2, 2000, "live again")
  await tick(150)
  eq(s1.items("message").length, 0, "re-sent history as billed items")
  eq(s1.of("response.create").length, 0, "a reply after the rejoin")
  c.done()
})


test("rejoin", "end() stops everything: socket closed, phase idle, no redial", async () => {
  const c = ctx()
  const s = await c.live()
  c.handle.end()
  await tick(100)
  assert(s.closedByClient !== null, "socket not closed by end()")
  assert(c.phases().includes("idle"), "no idle phase " + c.phases())
  const n = s.sent.length
  c.handle.sendAudio(frame(1))
  c.handle.say("hello?")
  eq(s.sent.length, n, "frames after end()")
  await tick(900)
  eq(c.xai.sockets.length, 1, "redialled after end()")
  c.xai.uninstall()
})
test("rejoin", "a drop after end() does not redial", async () => {
  const c = ctx()
  const s = await c.live()
  c.handle.end()
  s.serverClose(1006, "gone")
  await tick(900)
  eq(c.xai.sockets.length, 1, "sockets")
  c.xai.uninstall()
})
test("failure", "auth close (1008) -> failure grok_auth, phase failed, NO rejoin", async () => {
  const c = ctx()
  const s = await c.live()
  s.serverClose(1008, "policy violation")
  await waitFor(() => c.failures().length > 0, 2000, "failure event")
  eq(c.failures()[0].kind, "grok_auth", "failure kind")
  assert(c.failures()[0].message.length > 10, "empty failure message")
  await tick(1200)
  eq(c.xai.sockets.length, 1, "dialled again after an auth failure")
  assert(c.phases().includes("failed"), "phase failed missing: " + c.phases())
  assert(!hasSecret(JSON.stringify(c.failures())), "secret in the failure message")
  c.done()
})
test("failure", "a close whose reason says unauthorized / invalid key is an auth failure too", async () => {
  const c = ctx()
  const s = await c.live()
  s.serverClose(1006, "Unauthorized: invalid key")
  await waitFor(() => c.failures().length > 0, 2000, "failure event")
  eq(c.failures()[0].kind, "grok_auth", "failure kind")
  await tick(900)
  eq(c.xai.sockets.length, 1, "redialled")
  c.done()
})
test("failure", "a close before the first live session -> failure grok_connect", async () => {
  const c = ctx({}, undefined, { autoSession: false })
  c.xai.hook = null
  const s = await c.socket0()
  await waitFor(() => s.readyState === 1, 1000, "open")
  // Every dial drops before session.updated.
  const killAll = setInterval(() => c.xai.sockets.forEach((x) => x.readyState === 1 && x.serverClose(1006, "network down")), 20)
  try {
    await waitFor(() => c.failures().length > 0, 8000, "grok_connect failure")
  } finally {
    clearInterval(killAll)
  }
  eq(c.failures()[0].kind, "grok_connect", "failure kind")
  assert(c.phases().includes("failed"), "phase failed missing")
  c.done()
})
test("failure", "a server `error` event is logged and does not end the call", async () => {
  const c = ctx()
  const s = await c.live()
  const before = logged.length
  s.emit({ type: "error", error: { type: "invalid_request_error", message: "SERVER-SAID-NO" } })
  await tick(60)
  assert(logged.slice(before).some((l) => l.includes("SERVER-SAID-NO")), "error event not logged")
  eq(c.failures().length, 0, "an error event became a call failure")
  eq(c.phases().includes("failed") || c.phases().includes("idle"), false, "call ended on a server error event")
  c.done()
}, { note: "ASSUMPTION: the engine logs error.message. INTERFACE.md: 'the server error event is logged'." })
test("failure", "key absent: an empty token fails fast with a clear message and opens no socket", async () => {
  const c = ctx({ token: "" })
  await tick(200)
  if (c.xai.sockets.length > 0) {
    c.done()
    return { skip: "engine dials the server even with an empty token (INTERFACE.md leaves this to the server half, which must throw 'No xAI API key is set'). Optional hardening: fail fast in startGrok." }
  }
  assert(c.failures().length === 1 && /key|token|xai/i.test(c.failures()[0].message), "failure: " + JSON.stringify(c.failures()))
  assert(c.phases().includes("failed"), "phase failed missing")
  c.done()
}, { note: "Engine-level guard is not in INTERFACE.md; skipped when the engine does not guard." })

// ======================================================================
// billing: push-to-talk is billed for audio only; text items cost per item
// ======================================================================
test("billing", "push-to-talk: no audio sent between turns, and only function_call_output / typed words become conversation items", async () => {
  const c = ctx({ greeting: "Hi." })
  const s = await c.live()
  await feed(c.handle, 2000, 1)
  await tick(30)
  eq(s.of("input_audio_buffer.append").length, 0, "appends while not held")
  c.handle.announce("Job done.")
  c.handle.note("context")
  await tick(50)
  eq(s.of("conversation.item.create").filter((e) => e.item.type !== "function_call_output").length, 0, "billed items from app lines")
  c.handle.say("typed words")
  eq(s.items("message").length, 1, "the typed message is the one billed item")
  c.done()
})
test("billing", "idle hang-up: socket closes quietly after the idle window; the next press redials with conversation_id + fresh token and commits the held audio there", async () => {
  const c = ctx({ idleHangupMs: 300 })
  const s0 = await c.live()
  s0.reply("r1", { chunks: ["QUFB"], text: "hi" })
  await waitFor(() => s0.readyState === 3, 8000, "idle hang-up")
  await tick(50)
  eq(c.failures().length, 0, "failure on an idle hang-up")
  assert(!c.phases().includes("reconnecting"), "reconnecting on an idle hang-up")
  eq(c.xai.sockets.length, 1, "redialled without a press")
  c.handle.pttPress()
  const fed = await feed(c.handle, 400, 70)
  const s1 = await waitFor(() => c.xai.sockets[1], 2000, "redial on press")
  const u = new URL(s1.url.replace(/^ws/, "http"))
  eq(u.searchParams.get("conversation_id"), "conv-1", "conversation_id on the redial")
  eq(s1.protocols, ["xai-client-secret." + TOKEN2], "fresh token on the redial")
  c.handle.pttRelease()
  await waitFor(() => s1.of("input_audio_buffer.commit").length === 1, 2000, "commit on the new socket")
  assert(s1.appended().subarray(s1.appended().length - fed.length).equals(fed), "held audio lost across the redial")
  eq(s1.items("message").length, 0, "history re-sent")
  c.done()
})
test("billing", "idle hang-up waits for a running background tool", async () => {
  let release
  const c = ctx({ idleHangupMs: 200 }, () => new Promise((r) => (release = r)))
  const s = await c.live()
  await modelCalls(c, [["bg-9", "ask_opencode", { text: "slow" }]])
  s.responseDone("r-call")
  await tick(6000)
  eq(c.xai.sockets.length, 1, "sockets")
  assert(s.readyState !== 3, "hung up with a background call still open")
  release({ text: "late" })
  await waitFor(() => s.outputs().length === 1, 1000, "output")
  c.done()
})
test("billing", "usage.billable_audio_seconds: running total; increases logged, repeats not", async () => {
  const c = ctx()
  const s = await c.live()
  const before = logged.length
  for (const [id, sec] of [["u1", 1], ["u2", 2], ["u3", 2], ["u4", 3]]) {
    s.responseCreated(id)
    s.emit({ type: "response.done", response: { id, status: "completed", usage: { billable_audio_seconds: sec } } })
  }
  const lines = logged.slice(before).filter((l) => /billable audio seconds total:/.test(l))
  eq(lines.map((l) => l.replace(/.*total: /, "")), ["1", "2", "3"], "logged totals")
  c.done()
})
test("billing", "tool outputs are capped at 4000 characters", async () => {
  const c = ctx({}, async () => ({ text: "x".repeat(20000) }))
  const s = await c.live()
  await modelCalls(c, [["big", "read_file", { path: "a" }]])
  s.responseDone("r-call")
  await waitFor(() => s.outputs().length === 1, 1000, "output")
  assert(s.outputs()[0].item.output.length <= 4100, "output length " + s.outputs()[0].item.output.length)
  c.done()
})

// ======================================================================
// edge cases: usage estimate, early press, mute, drops mid-turn, rollover, limits
// ======================================================================
const b64Audio = (seconds, rate = 24000) => Buffer.alloc(Math.round(seconds * rate) * 2, 1).toString("base64")
test("edge", "usage estimate: audio sent + audio received measured locally, labeled an estimate until xAI reports billable seconds", async () => {
  const seen = []
  const c = ctx({ onUsage: (u) => seen.push(u) })
  const s = await c.live()
  c.handle.pttPress()
  await feed(c.handle, 1000, 1)
  c.handle.pttRelease()
  await waitFor(() => s.of("response.create").length >= 2 || s.of("input_audio_buffer.commit").length === 1, 1000, "commit")
  s.responseCreated("e1")
  s.audio("e1", b64Audio(2))
  s.emit({ type: "response.done", response: { id: "e1", status: "completed", usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } })
  const u = c.handle.usage()
  eq(u.source, "estimate", "source")
  assert(Math.abs(u.outputSeconds - 2) < 0.01, "output seconds " + u.outputSeconds)
  assert(u.inputSeconds >= 1 && u.inputSeconds <= 1.3, "input seconds " + u.inputSeconds)
  assert(Math.abs(u.usd - (u.seconds / 60) * 0.08) < 0.0001, "usd " + u.usd)
  assert(seen.length > 0 && seen[seen.length - 1].source === "estimate", "onUsage not called with an estimate")
  s.responseCreated("e2")
  s.emit({ type: "response.done", response: { id: "e2", status: "completed", usage: { billable_audio_seconds: 7 } } })
  eq(c.handle.usage().source, "xai", "source after xAI reports")
  eq(c.handle.usage().seconds, 7, "seconds after xAI reports")
  c.done()
})
test("edge", "a typed message adds $0.004 to the estimate; function_call_output adds nothing", async () => {
  const c = ctx()
  const s = await c.live()
  c.handle.say("hello there")
  eq(c.handle.usage().textItems, 1, "text items")
  assert(Math.abs(c.handle.usage().usd - 0.004) < 1e-9, "usd " + c.handle.usage().usd)
  await modelCalls(c, [["u-1", "read_file", { path: "a" }]])
  s.responseDone("r-call")
  await waitFor(() => s.outputs().length === 1, 1000, "output")
  eq(c.handle.usage().textItems, 1, "text items after a tool output")
  c.done()
})
test("edge", "PTT pressed before the session is live: pre-roll and held audio are kept, flushed once live, then commit + response.create", async () => {
  const c = ctx({}, undefined, { openDelayMs: 400 })
  const before = await feed(c.handle, 400, 1)
  c.handle.pttPress()
  const held = await feed(c.handle, 300, 40)
  c.handle.pttRelease()
  assert(c.xai.sockets[0] === undefined || c.xai.sockets[0].readyState !== 1 || c.xai.sockets[0].appended().length === 0, "audio sent before live")
  const s = await c.live()
  await waitFor(() => s.of("input_audio_buffer.commit").length === 1 && s.of("response.create").length >= 1, 2000, "commit + response.create")
  const roll = before.subarray(before.length - 13 * FRAME_BYTES)
  assert(s.appended().equals(Buffer.concat([roll, held])), `appended ${s.appended().length} bytes, expected ${roll.length + held.length}`)
  const types = s.types()
  assert(types.lastIndexOf("input_audio_buffer.append") < types.indexOf("input_audio_buffer.commit"), "commit before the audio")
  c.done()
})
test("edge", "mute during a PTT hold: the turn is dropped (buffer cleared, no commit, no reply); later frames are ignored", async () => {
  const c = ctx()
  const s = await c.live()
  c.handle.pttPress()
  await feed(c.handle, 300, 1)
  c.handle.mute(true)
  assert(c.handle.holding() === false, "still holding after mute")
  c.handle.pttRelease()
  await feed(c.handle, 200, 30)
  await tick(80)
  eq(s.of("input_audio_buffer.commit").length, 0, "commit after mute")
  eq(s.of("response.create").length, 0, "response.create after mute")
  assert(s.types().lastIndexOf("input_audio_buffer.clear") > s.types().indexOf("input_audio_buffer.append"), "no clear after the audio")
  c.handle.pttPress()
  assert(c.handle.holding() === false, "press while muted must be ignored")
  c.handle.mute(false)
  c.handle.pttPress()
  assert(c.handle.holding() === true, "press after unmute must work")
  c.done()
})
test("edge", "call ended while a tool runs: no output is sent, nothing throws, the socket is closed", async () => {
  let release
  const c = ctx({}, () => new Promise((r) => (release = r)))
  const s = await c.live()
  await modelCalls(c, [["end-1", "run_command", { command: "sleep" }]])
  s.responseDone("r-call")
  await waitFor(() => c.calls.length === 1, 1000, "onTool")
  c.handle.end()
  release({ ok: true })
  await tick(150)
  eq(s.outputs().length, 0, "output after the call ended")
  assert(s.readyState === 3, "socket still open")
  eq(c.failures().length, 0, "failures")
  c.done()
})
test("edge", "socket drops mid-turn (while holding): the new session gets the whole turn (pre-roll + audio before and after the drop), then commit", async () => {
  const c = ctx()
  const s0 = await c.live()
  const pre = await feed(c.handle, 300, 1)
  c.handle.pttPress()
  const a = await feed(c.handle, 200, 40)
  s0.serverClose(1011, "service unavailable")
  const b = await feed(c.handle, 200, 80)
  const s1 = await waitFor(() => c.xai.sockets[1], 4000, "second socket")
  await waitFor(() => c.phases().filter((p) => p === "live").length === 2, 3000, "live again")
  const c2 = await feed(c.handle, 100, 120)
  c.handle.pttRelease()
  await waitFor(() => s1.of("input_audio_buffer.commit").length === 1, 2000, "commit on the new socket")
  const roll = pre.subarray(pre.length - 13 * FRAME_BYTES)
  assert(s1.appended().equals(Buffer.concat([roll, a, b, c2])), `appended ${s1.appended().length} bytes, expected ${roll.length + a.length + b.length + c2.length}`)
  eq(s1.of("input_audio_buffer.commit").length, 1, "commits")
  c.done()
}, { })
test("edge", "socket drops after the turn was committed but before the reply started: the new session replays audio + commit + response.create", async () => {
  const c = ctx()
  const s0 = await c.live()
  c.handle.pttPress()
  const a = await feed(c.handle, 400, 1)
  c.handle.pttRelease()
  await waitFor(() => s0.of("input_audio_buffer.commit").length === 1, 1000, "commit")
  s0.serverClose(1011, "service unavailable")
  const s1 = await waitFor(() => c.xai.sockets[1], 4000, "second socket")
  await waitFor(() => s1.of("input_audio_buffer.commit").length === 1 && s1.of("response.create").length === 1, 3000, "replay")
  assert(s1.appended().subarray(s1.appended().length - a.length).equals(a), "audio not replayed")
  c.done()
})
test("edge", "session cap: shortly before 120 minutes the call rolls over to a fresh session (conversation_id, fresh token) without a failure or a second greeting", async () => {
  const c = ctx({ maxSessionMs: 3000, idleHangupMs: 0, greeting: "Hi." })
  const s0 = await c.live()
  await waitFor(() => s0.of("response.create").length === 1, 1000, "greeting")
  s0.reply("g1", { chunks: ["QUFB"], text: "Hi." })
  const s1 = await waitFor(() => c.xai.sockets[1], 9000, "rollover socket")
  eq(new URL(s1.url.replace(/^ws/, "http")).searchParams.get("conversation_id"), "conv-1", "conversation_id")
  eq(s1.protocols, ["xai-client-secret." + TOKEN2], "fresh token")
  await waitFor(() => s1.of("session.update").length === 1, 3000, "session.update on the new socket")
  await tick(200)
  eq(c.phases()[c.phases().length - 1], "live", "last phase")
  eq(c.failures().length, 0, "failures")
  assert(!c.phases().includes("reconnecting"), "rollover must not look like a reconnect")
  await tick(100)
  eq(s1.of("response.create").length, 0, "second greeting")
  c.done()
}, { slow: true })
test("edge", "10 concurrent sessions: a close or error that names the session limit becomes grok_busy with a plain message, and is not retried", async () => {
  const c = ctx()
  const s0 = await c.socket0()
  s0.serverClose(1013, "too many concurrent sessions")
  await waitFor(() => c.failures().length === 1, 1000, "failure")
  const f = c.failures()[0]
  eq(f.kind, "grok_busy", "kind")
  assert(/10 at once/.test(f.message) && /End another Grok call/.test(f.message), f.message)
  await tick(900)
  eq(c.xai.sockets.length, 1, "retried")
  c.done()
  const d = ctx()
  const t = await d.live()
  t.emit({ type: "error", error: { code: "rate_limit_exceeded", message: "Concurrent session limit reached for this team" } })
  await waitFor(() => d.failures().length === 1, 1000, "failure after live")
  eq(d.failures()[0].kind, "grok_busy", "kind after live")
  d.done()
})
test("edge", "park / wake notifications: onParked(true) on the idle hang-up, onParked(false) on the redial", async () => {
  const flags = []
  const c = ctx({ idleHangupMs: 300, onParked: (v) => flags.push(v) })
  const s0 = await c.live()
  await waitFor(() => s0.readyState === 3, 9000, "idle hang-up")
  eq(c.handle.idleParked(), true, "idleParked()")
  c.handle.pttPress()
  await waitFor(() => c.xai.sockets[1], 2000, "redial")
  eq(c.handle.idleParked(), false, "idleParked() after wake")
  eq(flags, [true, false], "onParked calls")
  c.done()
}, { slow: true })
test("edge", "the persona tells Grok to call tools silently (no filler before a tool) and keeps the one exception for background tools", async () => {
  const f = path.join(path.dirname(path.dirname(engine.file)), "gui", "grok-tuning.ts")
  if (!fs.existsSync(f)) return { skip: "grok-tuning.ts not found" }
  const src = fs.readFileSync(f, "utf8")
  assert(/call it straight away and say nothing before it/.test(src), "silent-tool rule missing")
  assert(!/say a two-to-four word filler/.test(src), "the old filler rule is still there")
  assert(/Background work \(ask_opencode, spawn_task\)/.test(src), "background exception missing")
  assert(/Talk plain, simple, short and direct/.test(src), "plain-talk rule missing")
  assert(/never \\"I can see it\\"/.test(src), "honest-perception rule missing")
  assert(/What you can do/.test(src), "tool directory missing")
})

// ======================================================================
// r3: background results are always told, transcripts do not repeat, resume falls back
// ======================================================================
const reportCreates = (s) => s.of("response.create").filter((e) => e.response && /background job/.test(String(e.response.instructions || "")))
test("results", "report() while idle: one reply whose instructions carry the result in plain words, and the result is kept in the notes", async () => {
  const c = ctx()
  const s = await c.live()
  c.handle.report('The job "fix tests" finished. All 12 tests pass now.')
  await waitFor(() => reportCreates(s).length === 1, 1000, "report reply")
  const instr = reportCreates(s)[0].response.instructions
  assert(/All 12 tests pass now/.test(instr) && /plain, simple, short/.test(instr) && /Do not ask permission/.test(instr), instr.slice(-300))
  assert(s.of("session.update").some((e) => /Background result \(already told to him\)/.test(JSON.stringify(e))), "result not in the notes")
  eq(s.items("message").length, 0, "billed text items")
  c.done()
})
test("results", "report() while the caller holds push-to-talk waits; it is told after his turn's reply is done, not over it", async () => {
  const c = ctx()
  const s = await c.live()
  c.handle.pttPress()
  await feed(c.handle, 200, 1)
  c.handle.report("The job finished.")
  await tick(60)
  eq(reportCreates(s).length, 0, "told while he holds")
  c.handle.pttRelease()
  await waitFor(() => s.of("input_audio_buffer.commit").length === 1, 1000, "commit")
  eq(reportCreates(s).length, 0, "told before his reply")
  s.reply("t1", { text: "Sure." })
  await waitFor(() => reportCreates(s).length === 1, 1000, "report after the reply")
  c.done()
})
test("results", "report() while parked (idle hang-up) redials and tells it, instead of dropping it", async () => {
  const c = ctx({ idleHangupMs: 300 })
  const s0 = await c.live()
  await waitFor(() => s0.readyState === 3, 9000, "idle hang-up")
  c.handle.report("The coding session finished your earlier request. Done.")
  const s1 = await waitFor(() => c.xai.sockets[1], 3000, "redial")
  await waitFor(() => reportCreates(s1).length === 1, 3000, "report on the new socket")
  c.done()
}, { slow: true })
test("results", "several results that land together are told in one reply, none dropped (the 8 s news throttle does not apply)", async () => {
  const c = ctx()
  const s = await c.live()
  c.handle.pttPress()
  c.handle.report("Job one finished.")
  c.handle.report("Job two finished.")
  c.handle.report("Job three finished.")
  c.handle.pttRelease()
  s.reply("t1", { text: "ok" })
  await waitFor(() => reportCreates(s).length === 1, 1000, "report")
  const instr = reportCreates(s)[0].response.instructions
  assert(/Job one/.test(instr) && /Job two/.test(instr) && /Job three/.test(instr), "a result was dropped")
  c.done()
})
test("results", "pendingReports(): results not told yet are handed back when the call ends, so the window can carry them", async () => {
  const c = ctx()
  await c.live()
  c.handle.pttPress()
  c.handle.report("Job finished late.")
  eq(c.handle.pendingReports(), ["Job finished late."], "pending")
  c.done()
})
test("transcript", "several cumulative 'completed' transcripts for one turn: the later ones rewrite the line (replace), a new turn starts fresh", async () => {
  const c = ctx()
  const s = await c.live()
  c.handle.pttPress()
  s.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "I want you to study" })
  s.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "I want you to study everything first." })
  c.handle.pttRelease()
  c.handle.pttPress()
  s.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "u2", transcript: "Next thing." })
  const finals = c.transcripts().filter((t) => t.role === "user" && t.final)
  eq(finals.map((t) => !!t.replace), [false, true, false], "replace flags")
  c.done()
})
test("resume", "a new call asked to resume an expired conversation: the socket closes before the session opens, so it starts fresh once (no failure)", async () => {
  const c = ctx({ resumeConversationId: "old-conv" }, undefined, { autoOpen: false })
  const s0 = await c.socket0()
  assert(/conversation_id=old-conv/.test(s0.url), "first dial did not resume")
  setTimeout(() => s0.serverClose(1011, "conversation not found"), 10)
  const s1 = await waitFor(() => c.xai.sockets[1], 3000, "fresh dial")
  assert(!/conversation_id=/.test(s1.url), "fresh dial still resumes: " + s1.url)
  s1.open()
  await waitFor(() => c.phases().includes("live"), 2000, "live")
  eq(c.failures().length, 0, "failures")
  c.done()
})
test("persona", "the tool directory in the Grok persona names every one of the call's tools", async () => {
  const f = path.join(path.dirname(path.dirname(engine.file)), "gui", "grok-tuning.ts")
  if (!fs.existsSync(f)) return { skip: "grok-tuning.ts not found" }
  const src = fs.readFileSync(f, "utf8")
  const missing = tools.map((t) => (t.tool_schema && t.tool_schema.function ? t.tool_schema.function.name : t.name)).filter((n) => n && !src.includes(n))
  eq(missing, [], "tools missing from the directory")
})

// ======================================================================
// logging and secrets
// ======================================================================
test("secrets", "log lines follow the scorecard wording ('[phonic-voice] grok ...')", async () => {
  const c = ctx()
  const s = await c.live()
  await modelCalls(c, [["l1", "read_file", {}]])
  s.responseDone("r-call")
  await waitFor(() => s.of("response.create").length === 1, 1000, "round trip")
  c.handle.end()
  await tick(60)
  const own = logged.filter((l) => l.startsWith("[phonic-voice] grok"))
  assert(own.length > 0, "no [phonic-voice] grok log lines")
  assert(own.some((l) => /tool_call read_file/.test(l)), "no 'tool_call read_file' line (call-scorecard.cjs parses it)")
  assert(own.some((l) => /setup complete in \d+ ms/.test(l)), "no 'setup complete in N ms' line")
  assert(own.some((l) => /call ended after \d+ ms with \d+ rejoins/.test(l)), "no 'call ended after N ms with N rejoins' line")
  c.xai.uninstall()
}, { note: "Wording from INTERFACE.md 'Logs'." })
test("secrets", "no token or key in any log line, event, frame or URL across the whole run", async () => {
  const leaks = []
  for (const l of logged) if (hasSecret(l)) leaks.push("log: " + l.slice(0, 100))
  for (const e of everyEvents) if (hasSecret(JSON.stringify(e))) leaks.push("event: " + e.type)
  for (const x of everyXai)
    for (const s of x.sockets) {
      if (hasSecret(s.url)) leaks.push("url: " + s.url)
      for (const raw of s.rawSent) if (hasSecret(raw)) leaks.push("frame: " + raw.slice(0, 80))
    }
  eq(leaks, [], "secret leaks")
})
test("secrets", "static: grok.ts never passes a token, key or secret identifier to a log call", async () => {
  if (engine.kind !== "real") return { skip: "needs the real src/voice/grok.ts" }
  const src = fs.readFileSync(engine.file, "utf8").split(/\r?\n/)
  const bad = []
  src.forEach((line, i) => {
    if (!/\blog\(|console\.(log|info|warn|error|debug)\(/.test(line)) return
    // Drop string literals and the plain text of template literals, keep ${expressions}.
    const code = line
      .replace(/`([^`]*)`/g, (_, body) => (body.match(/\$\{[^}]*\}/g) || []).join(" "))
      .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""')
    if (/\b(token|currentToken|apiKey|xaiKey|secret|authorization|protocols?|clientSecret)\b/i.test(code)) bad.push(`${i + 1}: ${line.trim().slice(0, 100)}`)
  })
  eq(bad, [], "log calls that mention a secret identifier")
})
test("secrets", "server half: src/index.ts has the clear 'No xAI API key is set' error, never logs the key, never returns it over RPC", async () => {
  const file = path.join(path.dirname(path.dirname(engine.file)), "index.ts")
  const idx = fs.existsSync(file) ? file : path.join(T.pluginRoot() || "", "src", "index.ts")
  if (!fs.existsSync(idx)) return { skip: "src/index.ts not found" }
  const src = fs.readFileSync(idx, "utf8")
  if (!/readXaiKey/.test(src)) return { skip: "readXaiKey() not in src/index.ts yet (engine owner has not wired the server half)" }
  assert(src.includes("No xAI key found. Set the XAI_API_KEY environment variable"), "the 'No xAI key found' message is missing")
  assert(/HKCU\\\\Environment/.test(src) && /REG_/.test(src), "the Windows registry fallback for XAI_API_KEY is missing")
  assert(/grokReady/.test(src) && /grokToken/.test(src), "grokToken / grokReady RPCs missing")
  const bad = []
  src.split(/\r?\n/).forEach((line, i) => {
    if (/\blog\(|console\.(log|info|warn|error|debug)\(/.test(line) && /\b(xaiKey|apiKey|key)\b/.test(line.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`/g, '""'))) bad.push(`${i + 1}: ${line.trim().slice(0, 100)}`)
  })
  eq(bad, [], "log calls near the key")
})
test("secrets", "harness with no key: exits non-zero with the 'No xAI API key is set' message and never goes to the network", async () => {
  const env = { ...process.env }
  delete env.XAI_API_KEY
  delete env.GROK_API_KEY
  const r = spawnSync(process.execPath, [path.join(T.testsDir, "scripts", "test-grok-harness.cjs"), "--live", "--no-bundle"], { env, encoding: "utf8", timeout: 20000 })
  const out = (r.stdout || "") + (r.stderr || "")
  assert(r.status !== 0, "exit code 0 without a key")
  assert(out.includes("No xAI API key is set"), "message missing; got: " + out.slice(0, 200))
  assert(!hasSecret(out), "secret in harness output")
})

// ======================================================================
;(async () => {
  engine = await T.loadEngine()
  T.state.kind = engine.kind
  tools = T.realTools()
  console.log(`engine under test: ${engine.kind.toUpperCase()} (${path.relative(process.cwd(), engine.file) || engine.file})`)
  console.log(`tool list: ${tools.length} tools from ${path.relative(process.cwd(), path.join(T.pluginRoot(), "src/gui/state.ts"))}\n`)
  if (engine.kind === "mock") console.log("NOTE: running against the reference mock (lib/mock-grok-engine.cjs); passes are shown as 'mock', not 'ok'. Unset GROK_ENGINE or set GROK_ENGINE=real to test src/voice/grok.ts.\n")
  for (const t of tests) {
    if (only && !t.group.includes(only) && !t.name.includes(only)) continue
    await T.check(t.name, t.fn, { group: t.group })
  }
  T.finish("grok engine", { jsonOut })
})().catch((e) => {
  console.log("test runner error:", e && e.stack ? e.stack : e)
  process.exit(2)
})
