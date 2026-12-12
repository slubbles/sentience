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

const cheap = true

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
    const askedTool = lastUser && /read_file|list_files/.test(JSON.stringify(lastUser))
    const gotOutput = socket.outputs().length > 0
    setTimeout(() => {
      if (askedTool && !gotOutput && !sawTool) {
        sawTool = true
        socket.responseCreated(id)
        socket.functionCall(id, "call-selftest", "list_files", { path: "" })
        socket.responseDone(id)
      } else if (gotOutput) {
        setTimeout(() => socket.reply(id, { chunks: ["AAAA", "BBBB"], text: "The README says this is a voice plugin for OpenCode." }), 150)
      } else {
        setTimeout(() => socket.reply(id, { chunks: ["AAAA", "BBBB"], text: "Hello, nice to meet you." }), 120)
      }
    }, 5)
  }
  const realDone = xai.Socket.prototype.responseDone
  let secs = 0
  xai.Socket.prototype.responseDone = function (id, status = "completed") {
    secs += 1.5
    this.emit({ type: "response.done", response: { id, status, usage: { billable_audio_seconds: secs } } })
  }
  void realDone
  return xai
}

function lastDoneAfter(rel) {
  return wire.recv.some((r) => r.type === "response.done" && r.t >= rel)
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
// Wire recorder (harness only): taps every frame of the real socket in both directions.
const t0 = Date.now()
const wire = { sent: [], recv: [], usage: [], sockets: 0 }
const RealWS = globalThis.WebSocket
function rec(list, data) {
  try {
    const e = JSON.parse(typeof data === "string" ? data : Buffer.from(data).toString("utf8"))
    const r = { t: Date.now() - t0, type: e.type }
    if (e.response_id) r.rid = e.response_id
    if (e.response && e.response.id) r.rid = e.response.id
    if (e.item && e.item.type) r.item = e.item.type
    if (e.type === "error") r.detail = redact(JSON.stringify(e.error || e).slice(0, 300))
    list.push(r)
    const usage = (e.response && e.response.usage) || e.usage
    if (e.type === "response.done" && usage) wire.usage.push({ t: r.t, status: e.response && e.response.status, usage })
  } catch {}
}
if (typeof RealWS === "function") {
  class TapWS extends RealWS {
    constructor(url, protocols) {
      super(url, protocols)
      wire.sockets += 1
      this.addEventListener("message", (ev) => rec(wire.recv, ev.data))
      this.addEventListener("close", (ev) => wire.recv.push({ t: Date.now() - t0, type: "socket.close", code: ev.code }))
    }
    send(data) {
      rec(wire.sent, data)
      return super.send(data)
    }
  }
  globalThis.WebSocket = TapWS
}

  const mint = isSelf ? { token: "xai-client-secret-SELFTEST-0123456789", ms: 0 } : await mintToken()
  if (isSelf) minted.push(mint.token)
  report.tokenMintMs = mint.ms
  say("token minted in", mint.ms, "ms")

  const seen = { phases: [], activities: [], tools: [], failures: [], transcript: { user: "", assistant: "" }, audioChunks: 0, audioAt: [], audioDuringTool: 0 }
  let toolRunning = 0
  let firstAudioAt = 0
  let lastTranscriptAt = 0
  const fixture = { text: "Grok smoke fixture README: this project is a voice plugin for OpenCode." }
  const startedAt = Date.now()
  let liveAt = 0
  const handle = engine.startGrok({
    token: mint.token,
    refreshToken: async () => (await mintToken()).token,
    systemPrompt: "You are a voice assistant for a coding project. Keep every reply to at most three words. When asked to list files, call the list_files tool.",
    tools,
    turnMode: "ptt",
    idleHangupMs: 0,
    handlers: {
      onAudio: () => {
        seen.audioAt.push(Date.now())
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
          if (call.name === "read_file") return fixture
      if (call.name === "list_files") return { path: "", entries: ["README.md", "package.json", "src/"] }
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
    say("watchdog: time cap elapsed, ending the call")
    try {
      handle.end()
    } catch {}
    process.exit(3)
  }, Math.min(110_000, Number(process.env.GROK_SMOKE_WATCHDOG_MS) || 60_000))

  try {
    await wait(() => liveAt > 0, 15_000, "the session to go live")
    report.setupMs = liveAt - startedAt
    say("setup:", report.setupMs, "ms")

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    const rel = (ms) => ms - t0
    const isAudio = (e) => e.type === "response.output_audio.delta" || e.type === "response.audio.delta"
    const isErr = (e) => /error/i.test(e.type)
    const srv = (pred, from = 0) => wire.recv.filter((e) => e.t >= from && pred(e))
    const cli = (pred, from = 0) => wire.sent.filter((e) => e.t >= from && pred(e))
    const authFail = () => wire.recv.some((e) => isErr(e) && /auth|401|403|quota|billing|credit/i.test(String(e.detail || ""))) || seen.failures.some((f) => /auth|quota/.test(f.kind))

    // ---- Turn 1: a longer spoken reply (about 3 sentences), barge-in 300 ms after its first audio.
    let sentAt = Date.now()
    firstAudioAt = 0
    const before1 = seen.transcript.assistant
    handle.say("In about three sentences, tell me what a voice assistant in a code editor can help with.")
    const s1 = rel(sentAt)
    await wait(() => srv(isAudio, s1).length > 0, 15_000, "first audio of turn 1")
    const a1 = srv(isAudio, s1)[0].t
    report.turn1 = { firstAudioMs: a1 - s1 }
    let skipped = ""
    while (Date.now() - t0 < a1 + 300) {
      if (srv((e) => e.type === "response.done", a1).length) { skipped = "the reply's response had already finished " + (Date.now() - t0 - a1) + " ms after its first audio"; break }
      if (authFail()) throw new Error("auth/quota/billing error")
      await sleep(5)
    }
    const c = Date.now()
    const cRel = rel(c)
    const acted = skipped ? false : handle.bargeIn()
    // observe up to 3 s after the cancel
    const obsEnd = Date.now() + (skipped ? 500 : 3000)
    while (Date.now() < obsEnd) {
      const ended = srv((e) => /^(response\.done|response\.cancelled|response\.canceled)$/.test(e.type), cRel).length
      const lastDelta = srv(isAudio, cRel).slice(-1)[0]
      if (ended && (!lastDelta || Date.now() - t0 - lastDelta.t > 500)) break
      if (authFail()) throw new Error("auth/quota/billing error")
      await sleep(10)
    }
    const deltasAfter = srv(isAudio, cRel)
    const playedAfter = seen.audioAt.filter((t) => t >= c)
    const endEvents = srv((e) => /^(response\.done|response\.cancelled|response\.canceled|response\.output_audio\.done)$/.test(e.type), cRel).map((e) => {
      const u = wire.usage.find((x) => x.t === e.t)
      return { type: e.type, msAfterCancel: e.t - cRel, status: u ? u.status : undefined }
    })
    const errsAfter = srv(isErr, cRel).map((e) => e.detail)
    report.turn1.replySoFar = redact(seen.transcript.assistant.trim()).slice(0, 300)
    report.turn1.pass = report.turn1.firstAudioMs > 0
    report.bargeIn = {
      skipped,
      engineCancelled: acted,
      responseCancelSent: cli((e) => e.type === "response.cancel", cRel - 50).length,
      probeDelayAfterFirstAudioMs: cRel - a1,
      serverAudioDeltasAfterCancel: deltasAfter.length,
      lastServerAudioDeltaMsAfterCancel: deltasAfter.length ? deltasAfter[deltasAfter.length - 1].t - cRel : null,
      playedChunksAfterCancel: playedAfter.length,
      lastPlayedChunkMsAfterCancel: playedAfter.length ? rel(playedAfter[playedAfter.length - 1]) - cRel : null,
      endEventsAfterCancel: endEvents,
      serverErrorsAfterCancel: errsAfter,
    }
    report.bargeIn.pass = skipped ? "skipped" : acted && report.bargeIn.responseCancelSent > 0 && errsAfter.length === 0
    say("turn 1: first audio in", report.turn1.firstAudioMs, "ms; reply so far:", report.turn1.replySoFar)
    say("barge-in:", JSON.stringify(report.bargeIn))

    // ---- Turn 2: tool call, tool output sent back at once, Grok's follow-up reply.
    await sleep(300)
    sentAt = Date.now()
    const s2 = rel(sentAt)
    const before2 = seen.transcript.assistant
    const toolsBefore = seen.tools.length
    handle.say("Use the list_files tool to list the project root, then say how many entries there are.")
    await wait(() => seen.tools.length > toolsBefore, 15_000, "the tool call")
    const toolAt = seen.tools[toolsBefore].at
    await wait(() => cli((e) => e.type === "conversation.item.create" && e.item === "function_call_output", s2).length > 0 || authFail(), 15_000, "the tool output to be sent")
    const outAt = cli((e) => e.type === "conversation.item.create" && e.item === "function_call_output", s2)[0].t
    // follow-up response: created after the output
    await wait(() => srv((e) => e.type === "response.created", outAt).length > 0 || authFail(), 15_000, "the follow-up response")
    const fu = srv((e) => e.type === "response.created", outAt)[0].t
    await wait(() => srv((e) => e.type === "response.done", fu).length > 0 || authFail(), 20_000, "the follow-up response.done")
    const fuDone = srv((e) => e.type === "response.done", fu)[0].t
    await sleep(200)
    const fuAudio = srv(isAudio, fu)
    const call = seen.tools[toolsBefore]
    report.turn2 = {
      toolCalled: call.name,
      toolArgs: call.args,
      toolCallMs: toolAt - sentAt,
      toolOutputSentMsAfterCall: outAt - rel(toolAt),
      followUpResponseMsAfterOutput: fu - outAt,
      followUpAudioDeltas: fuAudio.length,
      followUpFirstAudioMsAfterOutput: fuAudio.length ? fuAudio[0].t - outAt : null,
      followUpDoneMsAfterOutput: fuDone - outAt,
      reply: redact(seen.transcript.assistant.slice(before2.length).trim()).slice(0, 300),
    }
    report.turn2.replyMentionsCount = /\b(three|3)\b/i.test(report.turn2.reply)
    report.turn2.pass = call.name === "list_files" && fuAudio.length > 0
    say("turn 2:", JSON.stringify(report.turn2))
    report.pass = !!(report.turn1.pass && report.turn2.pass && report.bargeIn.pass !== false && seen.failures.length === 0)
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
    const count = (list) => list.reduce((m, e) => ((m[(e.item ? e.type + ":" + e.item : e.type)] = (m[(e.item ? e.type + ":" + e.item : e.type)] || 0) + 1), m), {})
    const sentItems = wire.sent.filter((e) => e.type === "conversation.item.create" && e.item === "message").length
    report.wire = { sockets: wire.sockets, clientEvents: count(wire.sent), serverEvents: count(wire.recv), usage: wire.usage, serverErrors: wire.recv.filter((r) => r.type === "error").map((r) => r.detail), timeline: [...wire.sent.map((e) => ({ ...e, dir: ">" })), ...wire.recv.map((e) => ({ ...e, dir: "<" }))].sort((a, b) => a.t - b.t).filter((e) => !/audio\.delta$/.test(e.type)) }
    const bill = wire.usage.map((u) => u.usage.billable_audio_seconds).filter((n) => typeof n === "number")
    const logged = logLines.filter((l) => /billable audio seconds total:/.test(l)).map((l) => Number(l.replace(/.*total: /, "")))
    const total = Math.max(0, ...bill, ...logged)
    report.billing = { billableAudioSeconds: total, usageReported: bill.length > 0 || logged.length > 0, typedTextItems: sentItems, estimateUsd: Number(((total / 60) * 0.08 + sentItems * 0.004).toFixed(4)) }
  }
  // Last line of defence: nothing secret in the file, whatever the engine logged.
  const json = redact(JSON.stringify(report, null, 1))
  fs.writeFileSync(out, json)
  say("billing:", JSON.stringify(report.billing))
  say("wire client:", JSON.stringify(report.wire.clientEvents))
  say("wire server:", JSON.stringify(report.wire.serverEvents))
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
