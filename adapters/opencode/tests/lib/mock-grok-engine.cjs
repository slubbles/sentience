/**
 * REFERENCE MOCK of src/voice/grok.ts, written from INTERFACE.md.
 *
 * Why it exists: it proves the tests and the fake xAI server are self-consistent
 * before the real engine lands. Tests that pass only against this mock are
 * reported as "MOCK" (pending real engine), never as "PASS". Where INTERFACE.md
 * is silent the mock makes a choice and marks it  // ASSUMPTION.
 */
const GROK_WS_URL = "wss://api.x.ai/v1/realtime"
const MIN_T = 1000
const MAX_T = 180000
const DEFAULT_T = 130000
const TOOL_ERROR = "The tool failed. Tell the user it did not work."
const TOOL_TIMEOUT = "That took too long. Tell the user to try again."
const WHEN_IDLE = new Set(["ask_opencode", "spawn_task"])
const SILENT = new Set(["remember", "forget", "stay_silent"])
const ACK = { status: "started", note: "the result arrives later on its own" }

const nameOf = (t) => ("tool_schema" in t ? t.tool_schema.function.name : t.name)
const clamp = (v) => (Number.isFinite(v) ? Math.min(MAX_T, Math.max(MIN_T, v)) : DEFAULT_T)

function startGrok(o) {
  const model = o.model || "grok-voice-latest"
  const turnMode = o.turnMode || "ptt"
  const inputRate = o.inputRate || 16000
  const info = new Map()
  for (const t of o.tools) {
    const wire = "tool_schema" in t
    const timeout = wire ? t.tool_call_output_timeout_ms : t.timeoutMs
    const async = (wire && t.execution_mode === "async") || WHEN_IDLE.has(nameOf(t)) || SILENT.has(nameOf(t))
    info.set(nameOf(t), { timeoutMs: clamp(timeout), async })
  }
  let socket = null, phase = "idle", activity = "quiet", ended = false, hadLive = false, greeted = false
  let convId = o.resumeConversationId || null, token = o.token, rejoins = 0, replySeq = 0
  let held = false, heldBytes = 0, muted = false, pendingContinue = false
  let batch = [], batchBytes = 0
  const seen = new Set()
  const responses = new Map() // id -> {active, calls:Set, answered:Set, silentOnly, done}
  const discarded = new Set()
  let current = null
  let speakingId = null
  const heldNotes = [], heldAnn = [], heldResults = []
  let userText = "", asstText = ""
  const log = (...p) => { try { console.log("[phonic-voice] grok", ...p) } catch {} }
  const emit = (e) => { try { o.handlers.onEvent(e) } catch {} }
  const setPhase = (p) => { if (phase !== p) { phase = p; emit({ type: "phase", phase: p }) } }
  const setActivity = (a) => { if (activity !== a) { activity = a; emit({ type: "activity", activity: a }) } }
  const send = (m) => { if (socket && socket.readyState === 1) try { socket.send(JSON.stringify(m)) } catch {} }
  let blockingRunning = 0
  const busy = () => (current && current.active) || speakingId !== null || blockingRunning > 0

  function sessionUpdate() {
    send({
      type: "session.update",
      session: {
        voice: o.voice || "eve",
        instructions: o.systemPrompt || "",
        turn_detection: turnMode === "vad" ? { type: "server_vad" } : null,
        audio: {
          input: { format: { type: "audio/pcm", rate: inputRate }, transcription: { model: "grok-transcribe" } },
          output: { format: { type: "audio/pcm", rate: 24000 } },
        },
        resumption: { enabled: true },
        tools: o.tools.map((t) => {
          const f = "tool_schema" in t ? t.tool_schema.function : t
          const { strict, ...parameters } = f.parameters || {}
          return { type: "function", name: f.name, description: f.description, parameters }
        }),
      },
    })
  }

  function connect() {
    let url = `${GROK_WS_URL}?model=${model}`
    if (convId && (rejoins > 0 || o.resumeConversationId)) url += `&conversation_id=${convId}`
    socket = new WebSocket(url, ["xai-client-secret." + token])
    const mine = socket
    mine.addEventListener("open", () => sessionUpdate())
    mine.addEventListener("message", (ev) => { if (mine === socket) onMessage(String(ev.data)) })
    mine.addEventListener("close", (ev) => { if (mine === socket) onClose(ev.code, ev.reason || "") })
  }

  function flushAudio() {
    if (batchBytes === 0) return
    const buf = Buffer.concat(batch)
    batch = []; batchBytes = 0
    send({ type: "input_audio_buffer.append", audio: buf.toString("base64") })
  }

  function maybeContinue(r) {
    if (!r || !r.done || r.continued) return
    if (r.calls.size === 0 || r.answered.size < r.calls.size) return
    r.continued = true
    if (r.silentOnly) return // SILENT tools never trigger a reply
    if (held) { pendingContinue = true; return } // ASSUMPTION: never speak over the caller's turn
    send({ type: "response.create" })
  }

  function deliverIdle() {
    if (busy() || held) return
    while (heldNotes.length) send({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: heldNotes.shift() }] } })
    if (heldAnn.length) {
      send({ type: "conversation.item.create", item: { type: "force_message", role: "assistant", content: [{ type: "output_text", text: heldAnn.shift() }] } })
      return
    }
    let again = false
    while (heldResults.length) {
      const h = heldResults.shift()
      send({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: h }] } })
      again = true
    }
    if (again) send({ type: "response.create" })
  }

  async function runTool(rid, ev) {
    const call = { id: ev.call_id, name: ev.name, parameters: {} }
    try { call.parameters = ev.arguments ? JSON.parse(ev.arguments) : {} } catch {}
    const r = responses.get(rid)
    if (r) r.calls.add(call.id)
    emit({ type: "tool", call })
    log("tool_call", call.name)
    setActivity("thinking")
    const i = info.get(call.name) || { timeoutMs: DEFAULT_T, async: false }
    const bg = i.async
    const answerNow = (output) => {
      send({ type: "conversation.item.create", item: { type: "function_call_output", call_id: call.id, output: typeof output === "string" ? output : JSON.stringify(output) } })
      if (r) { r.answered.add(call.id); maybeContinue(r) }
    }
    if (r && SILENT.has(call.name)) { r.silentOnly = r.silentOnly !== false; } else if (r) r.silentOnly = false
    if (bg) answerNow(ACK)
    if (!bg) blockingRunning += 1
    let timer
    const TIMEOUT = Symbol()
    const timeout = new Promise((res) => { timer = setTimeout(() => res(TIMEOUT), Math.max(MIN_T, i.timeoutMs - 500)) })
    let out
    try {
      const v = await Promise.race([Promise.resolve().then(() => o.handlers.onTool(call)), timeout])
      out = v === TIMEOUT ? TOOL_TIMEOUT : v
    } catch { out = TOOL_ERROR } finally { clearTimeout(timer); if (!bg) blockingRunning -= 1 }
    if (ended) return
    if (!bg) { answerNow(out); return }
    const text = typeof out === "string" ? out : JSON.stringify(out)
    if (SILENT.has(call.name)) {
      send({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: `[App note: result of ${call.name}: ${text}]` }] } })
    } else {
      heldResults.push(`[App note: result of ${call.name}: ${text}]`)
      deliverIdle()
    }
  }

  function onMessage(raw) {
    let e
    try { e = JSON.parse(raw) } catch { return }
    switch (e.type) {
      case "conversation.created": convId = e.conversation && e.conversation.id || convId; break
      case "session.updated": {
        if (phase === "live") break
        const wasLive = hadLive
        hadLive = true
        setPhase("live")
        log("setup complete in", Date.now() - startedAt, "ms")
        if (wasLive && o.recap) {
          Promise.resolve(o.recap()).then((t) => {
            if (t && !ended && socket) send({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: `The connection dropped and came back. Do not reply to this message. Here is what was said before it dropped, for your context only:\n\n${t}` }] } })
          }).catch(() => {})
        }
        if (!wasLive && !greeted && o.greeting && !o.resumeConversationId) { greeted = true; announce(o.greeting) }
        deliverIdle()
        break
      }
      case "response.created": {
        const id = e.response && e.response.id
        responses.set(id, { active: true, calls: new Set(), answered: new Set(), done: false })
        current = responses.get(id); current.id = id
        break
      }
      case "response.output_audio.delta": {
        if (discarded.has(e.response_id)) break
        if (speakingId !== e.response_id) { speakingId = e.response_id; replySeq += 1; log("time to first audio", Date.now() - lastUserAt, "ms after the caller's last words") }
        setActivity("speaking")
        try { o.handlers.onAudio(e.delta) } catch {}
        break
      }
      case "response.output_audio_transcript.delta":
        if (discarded.has(e.response_id)) break
        asstText += e.delta || ""
        emit({ type: "transcript", transcript: { role: "assistant", text: asstText, final: false } }); break
      case "response.output_audio_transcript.done":
        if (discarded.has(e.response_id)) break
        emit({ type: "transcript", transcript: { role: "assistant", text: e.transcript || asstText, final: true } }); asstText = ""; break
      case "conversation.item.input_audio_transcription.updated":
        userText = e.transcript || ""; emit({ type: "transcript", transcript: { role: "user", text: userText, final: false } }); break
      case "conversation.item.input_audio_transcription.completed":
        emit({ type: "transcript", transcript: { role: "user", text: e.transcript || userText, final: true } }); userText = ""; break
      case "input_audio_buffer.speech_started":
        if (turnMode === "vad") { if (busy()) bargeIn(); setActivity("user") }
        break
      case "input_audio_buffer.speech_stopped": lastUserAt = Date.now(); setActivity("thinking"); break
      case "response.function_call_arguments.done": {
        if (seen.has(e.call_id)) break
        seen.add(e.call_id)
        void runTool(e.response_id, e); break
      }
      case "response.done": {
        const id = e.response && e.response.id
        const r = responses.get(id)
        if (r) { r.active = false; r.done = true }
        if (current && current.id === id) current = null
        if (speakingId === id) speakingId = null
        if (!discarded.has(id)) setActivity("quiet")
        maybeContinue(r)
        deliverIdle()
        break
      }
      case "error": log("server error:", e.error && e.error.message); break
      default: break
    }
  }

  function onClose(code, reason) {
    log("socket closed, code:", code)
    if (ended) return
    const auth = code === 1008 || /auth|unauthori[sz]ed|invalid key/i.test(reason)
    if (auth) { emit({ type: "failure", failure: { kind: "grok_auth", message: "xAI refused the session token. Check the xAI API key." } }); setPhase("failed"); return }
    if (!hadLive) { emit({ type: "failure", failure: { kind: "grok_connect", message: `The Grok connection closed (${code}) before it was ready.` } }); setPhase("failed"); return }
    if (rejoins >= 10) { emit({ type: "failure", failure: { kind: "grok_connect", message: "Grok kept dropping and rejoining gave up." } }); setPhase("failed"); return }
    rejoins += 1
    setPhase("reconnecting")
    log("rejoin start after close", code, "attempt", rejoins)
    held = false
    const t0 = Date.now()
    setTimeout(async () => {
      if (ended) return
      try { if (o.refreshToken) token = await o.refreshToken() } catch {}
      phaseLiveReset()
      connect()
    }, 50)
  }
  function phaseLiveReset() { phase = "reconnecting"; current = null; speakingId = null }

  function bargeIn() {
    if (!busy()) return false
    const id = current ? current.id : speakingId
    send({ type: "response.cancel" })
    if (id) discarded.add(id)
    if (current) current.active = false
    current = null; speakingId = null
    setActivity("user")
    return true
  }

  function announce(text) {
    if (ended) return false
    if (busy() || held) { heldAnn.push(text); return true }
    send({ type: "conversation.item.create", item: { type: "force_message", role: "assistant", content: [{ type: "output_text", text }] } })
    return true
  }

  let lastUserAt = Date.now()
  const startedAt = Date.now()
  setPhase("connecting")
  log("engine: grok")
  if (!token) {
    emit({ type: "failure", failure: { kind: "grok_auth", message: "No xAI session token. Set XAI_API_KEY or add an xAI key with `opencode auth login`." } })
    setPhase("failed")
  } else connect()
  if (o.signal) o.signal.addEventListener("abort", () => handle.end())

  const handle = {
    sendAudio(b64) {
      if (ended || muted || phase === "failed") return
      if (turnMode === "ptt" && !held) return
      const buf = Buffer.from(b64, "base64")
      batch.push(buf); batchBytes += buf.length
      if (held) heldBytes += buf.length
      if (batchBytes >= inputRate * 2 * 0.1) flushAudio()
    },
    pttPress() {
      if (ended || held) return
      bargeIn()
      send({ type: "input_audio_buffer.clear" })
      held = true; heldBytes = 0; batch = []; batchBytes = 0
      setActivity("user")
    },
    pttRelease() {
      if (!held) return
      held = false
      flushAudio()
      lastUserAt = Date.now()
      if (heldBytes < inputRate * 2 * 0.1) {
        send({ type: "input_audio_buffer.clear" }); setActivity("quiet"); heldBytes = 0
        if (pendingContinue) { pendingContinue = false; send({ type: "response.create" }) }
        return
      }
      heldBytes = 0
      pendingContinue = false
      send({ type: "input_audio_buffer.commit" })
      send({ type: "response.create" })
      setActivity("thinking")
    },
    holding: () => held,
    say(text) {
      if (ended) return
      send({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text }] } })
      send({ type: "response.create" })
    },
    announce,
    note(text) {
      if (busy() || held) { heldNotes.push(text); return }
      send({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text }] } })
    },
    bargeIn,
    replyId: () => replySeq,
    mute(m) { muted = m },
    applyVoice() {},
    conversationId: () => convId,
    resumeHandle: () => null,
    end() {
      if (ended) return
      ended = true
      try { socket && socket.close(1000, "bye") } catch {}
      setPhase("idle")
      log("call ended after", Date.now() - startedAt, "ms with", rejoins, "rejoins")
    },
  }
  return handle
}

module.exports = { startGrok, GROK_WS_URL }
