/**
 * In-process fake of the xAI realtime (speech-to-speech) WebSocket server.
 *
 * It replaces globalThis.WebSocket, so the engine under test runs unchanged:
 * `new WebSocket(url, protocols)` returns a FakeXaiSocket. Nothing touches the
 * network and no key is needed.
 *
 * Only events named in https://docs.x.ai/developers/model-capabilities/audio/speech-to-speech
 * (and the add-voice skill) are produced or understood. Client events that the
 * docs do not list are marked UNDOCUMENTED below so a reader can see which
 * assertions rest on OpenAI-compatibility rather than on xAI's own page.
 *
 *   server -> client: session.created, session.updated, conversation.created,
 *     conversation.item.created, input_audio_buffer.speech_started / speech_stopped /
 *     committed, conversation.item.input_audio_transcription.updated (cumulative),
 *     response.created, response.output_audio.delta, response.output_audio_transcript.delta/.done,
 *     response.function_call_arguments.done, response.done, error
 *   client -> server: session.update, input_audio_buffer.append / commit / clear,
 *     conversation.item.create (message, function_call_output, force_message),
 *     response.create, response.cancel (UNDOCUMENTED on xAI's page; OpenAI-compatible)
 */

class FakeXaiSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  CONNECTING = 0
  OPEN = 1
  CLOSING = 2
  CLOSED = 3

  constructor(xai, url, protocols) {
    this.xai = xai
    this.url = String(url)
    this.protocols = protocols === undefined ? [] : Array.isArray(protocols) ? protocols.slice() : [protocols]
    this.readyState = 0
    this.sent = [] // parsed client events, in order
    this.rawSent = [] // the exact strings, for secret scans
    this.listeners = {}
    this.closedByClient = null
    this.index = xai.sockets.length
    this.conversationId = null
    xai.sockets.push(this)
    xai.log.push({ at: Date.now(), socket: this.index, dir: "open", url: this.url })
    if (xai.options.autoOpen) setTimeout(() => this.open(), xai.options.openDelayMs)
  }

  addEventListener(type, fn) {
    ;(this.listeners[type] ||= []).push(fn)
  }
  removeEventListener(type, fn) {
    this.listeners[type] = (this.listeners[type] || []).filter((x) => x !== fn)
  }
  fire(type, event) {
    for (const fn of this.listeners[type] || []) fn(event)
    const handler = this["on" + type]
    if (typeof handler === "function") handler.call(this, event)
  }

  // ---- what the engine calls ----
  send(data) {
    if (this.readyState !== 1) throw new Error("FakeXaiSocket.send on a socket that is not open (state " + this.readyState + ")")
    const text = typeof data === "string" ? data : String(data)
    this.rawSent.push(text)
    let event
    try {
      event = JSON.parse(text)
    } catch {
      throw new Error("engine sent a non-JSON frame")
    }
    event.__at = Date.now()
    this.sent.push(event)
    this.xai.log.push({ at: event.__at, socket: this.index, dir: "client", type: event.type })
    this.xai.onClientEvent(this, event)
  }
  close(code = 1000, reason = "") {
    if (this.readyState === 3) return
    this.closedByClient = { code, reason }
    this.readyState = 3
    // A real socket fires "close" asynchronously after the client closes it.
    setTimeout(() => this.fire("close", { code, reason, wasClean: true }), 0)
  }

  // ---- what the test drives ----
  open() {
    if (this.readyState !== 0) return
    this.readyState = 1
    this.fire("open", {})
    if (this.xai.options.autoSession) {
      const url = new URL(this.url.replace(/^ws/, "http"))
      this.conversationId = url.searchParams.get("conversation_id") || "conv-" + (this.index + 1)
      this.emit({ type: "session.created", session: { id: "sess-" + (this.index + 1) } })
      this.emit({ type: "conversation.created", conversation: { id: this.conversationId } })
    }
  }
  /** Server -> client event. Sync: the engine's handlers run before this returns. */
  emit(event) {
    if (this.readyState !== 1) return
    this.xai.log.push({ at: Date.now(), socket: this.index, dir: "server", type: event.type })
    this.fire("message", { data: JSON.stringify(event) })
  }
  serverClose(code, reason = "") {
    if (this.readyState === 3) return
    this.readyState = 3
    this.xai.log.push({ at: Date.now(), socket: this.index, dir: "server-close", code })
    this.fire("close", { code, reason, wasClean: code === 1000 })
  }

  // ---- convenience for scripting a model reply ----
  responseCreated(id) {
    this.emit({ type: "response.created", response: { id, status: "in_progress" } })
  }
  audio(id, b64) {
    this.emit({ type: "response.output_audio.delta", response_id: id, item_id: "item-" + id, output_index: 0, content_index: 0, delta: b64 })
  }
  say(id, text) {
    this.emit({ type: "response.output_audio_transcript.delta", response_id: id, delta: text })
  }
  sayDone(id, text) {
    this.emit({ type: "response.output_audio_transcript.done", response_id: id, transcript: text })
  }
  functionCall(id, callId, name, args) {
    this.emit({
      type: "response.function_call_arguments.done",
      response_id: id,
      item_id: "fc-" + callId,
      call_id: callId,
      name,
      arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}),
    })
  }
  responseDone(id, status = "completed") {
    this.emit({ type: "response.done", response: { id, status } })
  }
  /** A whole spoken reply: created, text, audio chunks, done. */
  reply(id, { chunks = ["AAAA"], text = "ok", done = true } = {}) {
    this.responseCreated(id)
    for (const c of chunks) this.audio(id, c)
    if (text) {
      this.say(id, text)
      this.sayDone(id, text)
    }
    if (done) this.responseDone(id)
  }

  // ---- inspection ----
  types() {
    return this.sent.map((e) => e.type)
  }
  of(type) {
    return this.sent.filter((e) => e.type === type)
  }
  items(itemType) {
    return this.sent.filter((e) => e.type === "conversation.item.create" && e.item && e.item.type === itemType)
  }
  outputs() {
    return this.items("function_call_output")
  }
  forceMessages() {
    return this.items("force_message")
  }
  /** Decoded bytes of every input_audio_buffer.append, concatenated, in order. */
  appended() {
    return Buffer.concat(this.of("input_audio_buffer.append").map((e) => Buffer.from(String(e.audio ?? e.delta ?? ""), "base64")))
  }
  get session() {
    const u = this.of("session.update")[0]
    return u ? u.session : undefined
  }
}

class FakeXai {
  constructor(options = {}) {
    this.options = { autoOpen: true, openDelayMs: 0, autoSession: true, autoForceMessage: true, ...options }
    this.sockets = []
    this.log = []
    /** Optional hook: (socket, event) => void, runs after the built-in behaviour. */
    this.hook = null
    this.responseSeq = 0
    const xai = this
    this.Socket = class extends FakeXaiSocket {
      constructor(url, protocols) {
        super(xai, url, protocols)
      }
    }
    // OPEN etc. on the class, as the engine may read WebSocket.OPEN.
    Object.assign(this.Socket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 })
  }
  install() {
    this.previous = globalThis.WebSocket
    globalThis.WebSocket = this.Socket
    return this
  }
  uninstall() {
    globalThis.WebSocket = this.previous
  }
  get last() {
    return this.sockets[this.sockets.length - 1]
  }
  nextResponseId() {
    return "resp-" + ++this.responseSeq
  }

  onClientEvent(socket, event) {
    const o = this.options
    if (event.type === "session.update" && o.autoSession) {
      setTimeout(() => socket.emit({ type: "session.updated", session: event.session }), 0)
    }
    if (event.type === "input_audio_buffer.commit") {
      socket.emit({ type: "input_audio_buffer.committed", item_id: "user-" + this.responseSeq })
    }
    if (event.type === "conversation.item.create" && event.item && event.item.type === "force_message" && o.autoForceMessage) {
      // "The server injects a full response lifecycle ... so the force message appears like a normal turn."
      const id = this.nextResponseId()
      const text = (event.item.content || []).map((c) => c.text).join("")
      setTimeout(() => socket.reply(id, { chunks: ["FORC"], text }), 0)
    }
    if (typeof this.hook === "function") this.hook(socket, event)
  }
}

async function waitFor(predicate, ms = 2000, label = "condition") {
  const end = Date.now() + ms
  for (;;) {
    let value
    try {
      value = predicate()
    } catch {
      value = false
    }
    if (value) return value
    if (Date.now() > end) throw new Error("timed out after " + ms + " ms waiting for " + label)
    await new Promise((r) => setTimeout(r, 4))
  }
}

module.exports = { FakeXai, FakeXaiSocket, waitFor }
