/**
 * LIVE smoke for the Grok engine: one short scripted call against the real xAI
 * realtime API. Costs a few cents (about $0.08 per minute of speech-to-speech,
 * and the whole run is under 2 minutes).
 *
 *   node tests/scripts/test-grok-harness.cjs              dry run: bundle + prerequisites, no network
 *   node tests/scripts/test-grok-harness.cjs --live       real call (needs XAI_API_KEY in the environment)
 *   node tests/scripts/test-grok-harness.cjs --selftest   the same script against the fake server (no key, no network)
 *   [--out report.json]   where the redacted JSON report goes (default tests/grok-harness-report.json)
 *   [--vad]               use server_vad instead of push-to-talk (text turns work either way)
 *
 * What it does, in order:
 *   1. mint an ephemeral client secret (POST /v1/realtime/client_secrets) with the key from XAI_API_KEY
 *   2. start the real grok.ts engine with the real 31-tool list; record setup time
 *   3. text turn:  say("Say hello in one short sentence.")  -> record time to first audio, collect the reply text
 *   4. tool turn:  say("Use read_file on README.md ...")    -> read_file must be called, no audio between the call
 *                  and its result (blocking tool), the reply must refer to the fixture result
 *   5. end the call, write the report
 *
 * Secrets: the key is read from the environment only (never from disk, never from `opencode auth`), kept in memory,
 * and every string that reaches stdout or the report goes through redact().
 */
const fs = require("fs")
const path = require("path")
const T = require("../lib/lib-grok-test.cjs")
const { FakeXai } = require("../lib/fake-xai.cjs")

const args = process.argv.slice(2)
const isLive = args.includes("--live")
const isSelf = args.includes("--selftest")
const vad = args.includes("--vad")
const out = args.includes("--out") ? args[args.indexOf("--out") + 1] : path.join(T.testsDir, "grok-harness-report.json")

const KEY = (process.env.XAI_API_KEY || "").trim()
const secrets = () => [KEY, ...minted].filter((s) => s && s.length >= 8)
const minted = []
function redact(text) {
  let s = String(text)
  for (const secret of secrets()) s = s.split(secret).join("[redacted]")
  return s
    .replace(/xai-[A-Za-z0-9_\-.]{12,}/g, "[redacted]")
    .replace(/(Bearer\s+)\S+/gi, "$1[redacted]")
    .replace(/(xai-client-secret\.)\S+/g, "$1[redacted]")
}
const say = (...p) => console.log(redact(p.join(" ")))

const NO_KEY = "No xAI API key is set. Set XAI_API_KEY (this harness reads only the environment), or add one with `opencode auth login` for xAI and export it."

async function mintToken() {
  const started = Date.now()
  const response = await fetch("https://api.x.ai/v1/realtime/client_secrets", {
    method: "POST",
    headers: { authorization: "Bearer " + KEY, "content-type": "application/json" },
    body: JSON.stringify({ expires_after: { seconds: 300 } }),
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error(`client_secrets failed with HTTP ${response.status}`)
  const body = await response.json()
  const token = (body && (body.value || (body.client_secret && body.client_secret.value) || body.token)) || ""
  if (typeof token !== "string" || !token) throw new Error("client_secrets returned no token (looked for value, client_secret.value, token)")
  minted.push(token)
  return { token, ms: Date.now() - started }
}

/** Scripted stand-in for xAI, used by --selftest so the harness itself can be checked offline. */
function installFakeServer() {
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ value: "xai-client-secret-SELFTEST-0123456789" }) })
  const xai = new FakeXai({ openDelayMs: 40 }).install()
  let sawTool = false
  xai.hook = (socket, event) => {
    if (event.type !== "response.create") return
    const id = xai.nextResponseId()
    const lastUser = [...socket.sent].reverse().find((e) => e.type === "conversation.item.create" && e.item.type === "message")
    const askedTool = lastUser && JSON.stringify(lastUser).includes("read_file")
    const gotOutput = socket.outputs().length > 0
    setTimeout(() => {
      if (askedTool && !gotOutput && !sawTool) {
        sawTool = true
        socket.responseCreated(id)
        socket.functionCall(id, "call-selftest", "read_file", { path: "README.md" })
        socket.responseDone(id)
      } else if (gotOutput) {
        setTimeout(() => socket.reply(id, { chunks: ["AAAA", "BBBB"], text: "The README says this is a voice plugin for OpenCode." }), 150)
      } else {
        setTimeout(() => socket.reply(id, { chunks: ["AAAA", "BBBB"], text: "Hello, nice to meet you." }), 120)
      }
    }, 5)
  }
  return xai
}

async function run() {
  const engine = await T.loadEngine()
  if (engine.kind !== "real") {
    say("note: src/voice/grok.ts not found; using the reference mock engine (" + engine.file + ")")
  }
  const tools = T.realTools()
  const report = { at: new Date().toISOString(), engine: engine.kind, mode: isSelf ? "selftest (fake server)" : "live", turnMode: vad ? "vad" : "ptt", tools: tools.length }
  const logLines = []
  const originalLog = console.log
  console.log = (...parts) => {
    const line = parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ")
    if (line.startsWith("[phonic-voice]")) logLines.push(redact(line))
    else originalLog(...parts)
  }

  let xai = null
  if (isSelf) xai = installFakeServer()
  const mint = isSelf ? { token: "xai-client-secret-SELFTEST-0123456789", ms: 0 } : await mintToken()
  if (isSelf) minted.push(mint.token)
  report.tokenMintMs = mint.ms
  say("token minted in", mint.ms, "ms")

  const seen = { phases: [], activities: [], tools: [], failures: [], transcript: { user: "", assistant: "" }, audioChunks: 0, audioDuringTool: 0 }
  let toolRunning = 0
  let firstAudioAt = 0
  let lastTranscriptAt = 0
  const fixture = { text: "Grok smoke fixture README: this project is a voice plugin for OpenCode." }
  const startedAt = Date.now()
  let liveAt = 0
  const handle = engine.startGrok({
    token: mint.token,
    refreshToken: async () => (await mintToken()).token,
    systemPrompt: "You are a voice assistant for a coding project. Use tools to answer. Keep replies to one short sentence.",
    tools,
    turnMode: vad ? "vad" : "ptt",
    handlers: {
      onAudio: () => {
        seen.audioChunks += 1
        if (toolRunning > 0) seen.audioDuringTool += 1
        if (!firstAudioAt) firstAudioAt = Date.now()
      },
      onEvent: (event) => {
        if (event.type === "phase") {
          seen.phases.push(event.phase)
          if (event.phase === "live" && !liveAt) liveAt = Date.now()
        } else if (event.type === "activity") seen.activities.push(event.activity)
        else if (event.type === "failure") seen.failures.push({ kind: event.failure.kind, message: redact(event.failure.message) })
        else if (event.type === "transcript" && event.transcript.final) {
          seen.transcript[event.transcript.role] += " " + event.transcript.text
          lastTranscriptAt = Date.now()
        }
      },
      onTool: async (call) => {
        seen.tools.push({ name: call.name, args: call.parameters, at: Date.now() })
        toolRunning += 1
        try {
          await new Promise((r) => setTimeout(r, 400)) // a real tool takes time
          if (call.name === "read_file") return fixture
          return { error: "not available in the smoke test" }
        } finally {
          toolRunning -= 1
        }
      },
    },
  })

  const wait = async (predicate, ms, label) => {
    const end = Date.now() + ms
    while (!predicate()) {
      if (seen.failures.length) throw new Error(`call failed: ${seen.failures[0].kind}: ${seen.failures[0].message}`)
      if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${label}`)
      await new Promise((r) => setTimeout(r, 25))
    }
  }
  const watchdog = setTimeout(() => {
    say("watchdog: 110 s elapsed, ending the call")
    try {
      handle.end()
    } catch {}
    process.exit(3)
  }, 110_000)
  watchdog.unref()

  try {
    await wait(() => liveAt > 0, 15_000, "the session to go live")
    report.setupMs = liveAt - startedAt
    say("setup:", report.setupMs, "ms")

    // Turn 1: plain text turn.
    let sentAt = Date.now()
    firstAudioAt = 0
    const before1 = seen.transcript.assistant
    handle.say("Say hello in one short sentence.")
    await wait(() => firstAudioAt > 0, 20_000, "first audio of turn 1")
    report.turn1 = { firstAudioMs: firstAudioAt - sentAt }
    await wait(() => seen.transcript.assistant !== before1, 15_000, "the reply transcript of turn 1")
    report.turn1.reply = redact(seen.transcript.assistant.trim()).slice(0, 200)
    report.turn1.audioChunks = seen.audioChunks
    report.turn1.pass = report.turn1.firstAudioMs > 0 && seen.audioChunks > 0 && report.turn1.reply.length > 0
    say("turn 1: first audio in", report.turn1.firstAudioMs, "ms")
    await new Promise((r) => setTimeout(r, 800))

    // Turn 2: a tool call.
    sentAt = Date.now()
    firstAudioAt = 0
    const before2 = seen.transcript.assistant
    const toolsBefore = seen.tools.length
    const chunksBefore = seen.audioChunks
    handle.say("Use the read_file tool to read README.md, then tell me in one short sentence what this project is.")
    await wait(() => seen.tools.length > toolsBefore, 25_000, "the tool call")
    const toolAt = seen.tools[toolsBefore].at
    await wait(() => firstAudioAt > 0 && seen.transcript.assistant !== before2, 30_000, "the spoken answer after the tool")
    const call = seen.tools[toolsBefore]
    report.turn2 = {
      toolCalled: call.name,
      toolArgs: call.args,
      toolCallMs: toolAt - sentAt,
      firstAudioMs: firstAudioAt - sentAt,
      firstAudioAfterToolMs: firstAudioAt - toolAt,
      audioChunksDuringBlockingTool: seen.audioDuringTool,
      reply: redact(seen.transcript.assistant.slice(before2.length).trim()).slice(0, 300),
    }
    report.turn2.replyMentionsResult = /voice|plugin|opencode|fixture|project/i.test(report.turn2.reply)
    report.turn2.pass = call.name === "read_file" && seen.audioDuringTool === 0 && report.turn2.replyMentionsResult
    say("turn 2: tool", call.name, "then first audio", report.turn2.firstAudioAfterToolMs, "ms after the tool call; audio during the tool:", seen.audioDuringTool)
    await new Promise((r) => setTimeout(r, 600))
    report.pass = !!(report.turn1.pass && report.turn2.pass && seen.failures.length === 0)
  } catch (error) {
    report.error = redact(error && error.message ? error.message : error)
    report.pass = false
  } finally {
    clearTimeout(watchdog)
    try {
      handle.end()
    } catch {}
    console.log = originalLog
    report.durationMs = Date.now() - startedAt
    report.phases = seen.phases
    report.failures = seen.failures
    report.engineLog = logLines.slice(0, 60)
    if (xai) xai.uninstall()
  }
  // Last line of defence: nothing secret in the file, whatever the engine logged.
  const json = redact(JSON.stringify(report, null, 1))
  fs.writeFileSync(out, json)
  say(report.pass ? "\nGROK SMOKE PASS" : "\nGROK SMOKE FAIL" + (report.error ? ": " + report.error : ""), "->", out)
  process.exit(report.pass ? 0 : 1)
}

;(async () => {
  if (isLive && !isSelf && !KEY) {
    console.log(NO_KEY)
    process.exit(2)
  }
  if (isLive || isSelf) return run()
  // Dry run: no network, no spend.
  const engine = await T.loadEngine()
  const tools = T.realTools()
  const pre = {
    engine: engine.kind + " (" + path.relative(process.cwd(), engine.file) + ")",
    tools: tools.length,
    nodeWebSocket: typeof globalThis.WebSocket === "function",
    xaiKeyInEnvironment: KEY.length > 0, // a boolean; the key itself is never printed
  }
  console.log("bundle: ok")
  console.log("prerequisites:", JSON.stringify(pre))
  const ready = engine.kind === "real" && pre.nodeWebSocket && pre.xaiKeyInEnvironment && tools.length === 31
  console.log(ready ? "\ndry run ok: ready for --live" : "\ndry run: NOT ready for --live (" + (pre.xaiKeyInEnvironment ? "see prerequisites" : NO_KEY) + ")")
  process.exit(ready ? 0 : 1)
})().catch((error) => {
  console.log("harness error:", redact(error && error.message ? error.message : error))
  process.exit(1)
})
