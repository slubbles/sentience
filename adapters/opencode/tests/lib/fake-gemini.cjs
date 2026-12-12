/**
 * In-process fake of the Gemini Live (BidiGenerateContentConstrained) WebSocket.
 *
 * Replaces globalThis.WebSocket so the real engine (src/voice/gemini.ts) runs
 * unchanged. No network, no key. Server behaviour modelled on the Live API docs
 * (aistudio.google.com/docs/live-api): setup -> setupComplete; a
 * sessionResumptionUpdate with a new handle; with automatic activity detection
 * disabled, activityStart during a reply interrupts it (START_OF_ACTIVITY_INTERRUPTS,
 * the default activityHandling) and the model answers after activityEnd.
 * What the real server does with audio (recognition, compression, billing) is NOT
 * modelled: those need a live call.
 */
class FakeGeminiSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  constructor(server, url) {
    this.server = server
    this.url = String(url)
    this.readyState = 0
    this.binaryType = "blob"
    this.sent = []
    this.rawSent = []
    this.listeners = {}
    this.closedByClient = null
    this.index = server.sockets.length
    this.speaking = false
    server.sockets.push(this)
    setTimeout(() => this.open(), 5)
  }
  addEventListener(type, fn) {
    ;(this.listeners[type] ||= []).push(fn)
  }
  removeEventListener(type, fn) {
    this.listeners[type] = (this.listeners[type] || []).filter((x) => x !== fn)
  }
  fire(type, event) {
    for (const fn of this.listeners[type] || []) fn(event)
  }
  open() {
    if (this.readyState !== 0) return
    this.readyState = 1
    this.fire("open", {})
  }
  send(data) {
    if (this.readyState !== 1) throw new Error("send on a socket that is not open")
    const text = String(data)
    this.rawSent.push(text)
    const msg = JSON.parse(text)
    msg.__at = Date.now()
    this.sent.push(msg)
    this.server.onClient(this, msg)
  }
  close(code = 1000, reason = "") {
    if (this.readyState === 3) return
    this.closedByClient = { code, reason }
    this.readyState = 3
    setTimeout(() => this.fire("close", { code, reason }), 0)
  }
  // ---- server side ----
  emit(message) {
    if (this.readyState !== 1) return
    this.fire("message", { data: JSON.stringify(message) })
  }
  serverClose(code, reason = "") {
    this.readyState = 3
    this.fire("close", { code, reason })
  }
  /** Messages the client sent that carry `key` (setup, realtimeInput, clientContent, toolResponse). */
  of(key) {
    return this.sent.filter((m) => key in m)
  }
  realtime(kind) {
    return this.of("realtimeInput").filter((m) => kind in m.realtimeInput)
  }
  /** The order of what the client sent, as short names. */
  kinds() {
    return this.sent.map((m) => {
      if (m.realtimeInput) return Object.keys(m.realtimeInput)[0]
      return Object.keys(m).find((k) => k !== "__at")
    })
  }
  clientTexts() {
    return this.of("clientContent").map((m) => (m.clientContent.turns || []).map((t) => (t.parts || []).map((p) => p.text || "").join("")).join("\n"))
  }
  /** A model reply: audio chunks with their output transcription, then turnComplete. */
  reply(text, { chunks = 2, chunkBytes = 4800, complete = true, userWords } = {}) {
    this.speaking = true
    const words = String(text).split(" ")
    const per = Math.ceil(words.length / chunks)
    for (let i = 0; i < chunks; i++) {
      const piece = words.slice(i * per, (i + 1) * per).join(" ")
      this.emit({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.alloc(chunkBytes, 1 + i).toString("base64") } }] } } })
      if (piece) this.emit({ serverContent: { outputTranscription: { text: (i ? " " : "") + piece } } })
      if (i === 0 && userWords) for (const w of userWords) this.emit({ serverContent: { inputTranscription: { text: w } } })
    }
    if (complete) this.complete()
  }
  complete() {
    this.speaking = false
    this.emit({ serverContent: { generationComplete: true } })
    this.emit({ serverContent: { turnComplete: true } })
  }
  toolCall(calls) {
    this.emit({ toolCall: { functionCalls: calls.map(([id, name, args]) => ({ id, name, args })) } })
  }
  usage(audioIn, audioOut, textIn = 0, textOut = 0) {
    this.emit({
      usageMetadata: {
        promptTokenCount: audioIn + textIn,
        responseTokenCount: audioOut + textOut,
        promptTokensDetails: [{ modality: "AUDIO", tokenCount: audioIn }, { modality: "TEXT", tokenCount: textIn }],
        responseTokensDetails: [{ modality: "AUDIO", tokenCount: audioOut }, { modality: "TEXT", tokenCount: textOut }],
      },
    })
  }
}

class FakeGemini {
  constructor({ autoAnswer = true } = {}) {
    this.sockets = []
    this.autoAnswer = autoAnswer
    this.handles = 0
    this.answered = []
  }
  install() {
    this.saved = globalThis.WebSocket
    const server = this
    const Ctor = function (url) {
      return new FakeGeminiSocket(server, url)
    }
    Ctor.CONNECTING = 0
    Ctor.OPEN = 1
    Ctor.CLOSING = 2
    Ctor.CLOSED = 3
    globalThis.WebSocket = Ctor
    return this
  }
  uninstall() {
    for (const s of this.sockets) if (s.readyState === 1) s.readyState = 3
    globalThis.WebSocket = this.saved
  }
  last() {
    return this.sockets[this.sockets.length - 1]
  }
  onClient(sock, msg) {
    if (msg.setup) {
      setTimeout(() => {
        sock.emit({ setupComplete: {} })
        this.handles += 1
        sock.emit({ sessionResumptionUpdate: { newHandle: "handle-" + this.handles, resumable: true } })
      }, 2)
      return
    }
    if (msg.realtimeInput && "activityStart" in msg.realtimeInput && sock.speaking) {
      // activityHandling START_OF_ACTIVITY_INTERRUPTS (the default): the reply stops.
      sock.speaking = false
      setTimeout(() => sock.emit({ serverContent: { interrupted: true } }), 1)
      return
    }
    if (!this.autoAnswer || !msg.clientContent || msg.clientContent.turnComplete !== true) return
    const text = (msg.clientContent.turns || []).map((t) => (t.parts || []).map((p) => p.text || "").join("")).join("\n")
    const narration = text.match(/^\[App narration[^\]]*\][^"]*"([\s\S]*)"$/)
    if (narration) {
      this.answered.push({ kind: "narration", text: narration[1] })
      setTimeout(() => sock.reply(narration[1]), 3)
      return
    }
    if (/^\[App result/.test(text)) {
      const body = text.split("\n\n").slice(1).join("\n\n")
      this.answered.push({ kind: "result", text: body })
      setTimeout(() => sock.reply("Result: " + body.replace(/\s+/g, " ").slice(0, 300)), 3)
    }
  }
}

async function waitFor(cond, ms, what) {
  const until = Date.now() + ms
  for (;;) {
    let ok = false
    try {
      ok = !!(await cond())
    } catch {}
    if (ok) return
    if (Date.now() > until) throw new Error("timed out waiting for " + what)
    await new Promise((r) => setTimeout(r, 10))
  }
}

module.exports = { FakeGemini, FakeGeminiSocket, waitFor }
