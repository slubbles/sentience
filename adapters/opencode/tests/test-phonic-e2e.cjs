/**
 * End-to-end, offline, for the Phonic path: the real window store
 * (src/gui/state.ts) -> the real RPC handlers (src/index.ts) -> the real Phonic
 * engine (src/voice/phonic.ts, unmodified) -> a fake Phonic WebSocket server.
 * The same path the Call button takes when the saved engine is phonic.
 *
 * Faked edges only: WebSocket (Phonic's wss), the agent/token RPCs (they call
 * Phonic's REST API), the microphone and speaker, the coding-session bridge.
 * No key, no network, no cost.
 *
 *   node tests/test-phonic-e2e.cjs            (PHONIC_PLUGIN_DIR=<plugin root> to test another tree)
 */
const { build } = require("esbuild")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { pathToFileURL } = require("url")

const ROOT = path.resolve(process.env.PHONIC_PLUGIN_DIR || path.join(__dirname, ".."))
const NM = [path.join(ROOT, "node_modules"), path.join(__dirname, "..", "node_modules")]
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))
const evidence = []
const captured = []
const BASE = "BASE-PROMPT-MARKER: You are the voice of OpenCode."

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "phonic-e2e-"))
const workspace = path.join(tmp, "workspace")
fs.mkdirSync(workspace)
process.env.PHONIC_DOWNLOADS = path.join(tmp, "downloads")
fs.mkdirSync(process.env.PHONIC_DOWNLOADS)
globalThis.fetch = async (url) => {
  throw new TypeError("network blocked in test: " + String(url))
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
    await tick(10)
  }
}

// ---------- fake Phonic WebSocket ----------
class FakePhonicSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  constructor(url) {
    this.url = String(url)
    this.readyState = 0
    this.sent = []
    this.listeners = {}
    FakePhonicSocket.all.push(this)
    setTimeout(() => {
      if (this.readyState !== 0) return
      this.readyState = 1
      this.fire("open", {})
    }, 5)
  }
  addEventListener(type, fn) {
    ;(this.listeners[type] ||= []).push(fn)
  }
  fire(type, ev) {
    for (const fn of this.listeners[type] || []) fn(ev)
  }
  send(data) {
    const msg = JSON.parse(data)
    this.sent.push(msg)
    if (msg.type === "config" && !FakePhonicSocket.closeOnConfig) {
      setTimeout(() => {
        this.emit({ type: "ready_to_start_conversation" })
        this.emit({ type: "conversation_created", conversation_id: "conv_fake_" + FakePhonicSocket.all.length })
      }, 5)
    }
    if (msg.type === "config" && FakePhonicSocket.closeOnConfig) {
      const [code, reason] = FakePhonicSocket.closeOnConfig
      setTimeout(() => this.serverClose(code, reason), 5)
    }
  }
  emit(obj) {
    if (this.readyState !== 1) return
    this.fire("message", { data: JSON.stringify(obj) })
  }
  serverClose(code, reason) {
    if (this.readyState === 3) return
    this.readyState = 3
    this.fire("close", { code, reason })
  }
  close(code = 1000, reason = "") {
    if (this.readyState === 3) return
    this.readyState = 3
    setTimeout(() => this.fire("close", { code, reason }), 1)
  }
  of(type) {
    return this.sent.filter((m) => m.type === type)
  }
}
FakePhonicSocket.all = []
FakePhonicSocket.closeOnConfig = null
globalThis.WebSocket = FakePhonicSocket

// ---------- bundles ----------
const cache = new Map()
async function load(entry, plugins = [], browser = false) {
  if (!cache.has(entry)) {
    const out = path.join(tmp, "b" + cache.size + ".mjs")
    await build({
      entryPoints: [path.join(ROOT, entry)],
      bundle: true,
      platform: "node",
      format: "esm",
      outfile: out,
      logLevel: "silent",
      nodePaths: NM,
      banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
      plugins,
      ...(browser ? { conditions: ["browser"] } : {}),
    })
    cache.set(entry, out)
  }
  return cache.get(entry)
}
let seq = 0
const fresh = (file) => import(pathToFileURL(file).href + "?n=" + ++seq)

const windowPlugin = {
  name: "window-stubs",
  setup(b) {
    // The real Phonic engine is under test: voice/phonic is NOT stubbed.
    b.onResolve({ filter: /voice\/bridge$/ }, (a) => ({ path: a.path, namespace: "bridge-stub" }))
    b.onLoad({ filter: /.*/, namespace: "bridge-stub" }, () => ({
      loader: "js",
      contents: `
        export async function askSession() { return { timedOut: false, text: "The answer." } }
        export function speakable(t) { return String(t || "") }
        export function loose(t) { return String(t || "") }`,
    }))
    b.onResolve({ filter: /voice\/audio$/ }, (a) => ({ path: a.path, namespace: "audio-stub" }))
    b.onLoad({ filter: /.*/, namespace: "audio-stub" }, () => ({
      loader: "js",
      contents: `
        export async function startMicrophone(onFrame) { globalThis.__mic = onFrame; return { stop() {}, setMuted() {}, level: () => 0.2, dropped: () => 0, lag: () => 0 } }
        export function createPlayer() {
          return new Proxy({}, { get: (_, k) => {
            if (k === "then") return undefined
            if (k === "push") return (c) => { (globalThis.__played ||= []).push(c) }
            if (k === "state") return () => "running"
            return () => 0
          } })
        }
        export async function listInputDevices() { return [] }`,
    }))
  },
}

async function scenario({ settings = {}, keepStorage = false } = {}) {
  const server = (await fresh(await load("src/index.ts"))).default
  const kv = new Map()
  const handlers = {}
  const ctx = {
    storage: { get: async (k) => kv.get(k), set: async (k, v) => void kv.set(k, v), delete: async (k) => void kv.delete(k) },
    location: { directory: workspace },
    session: { get: async () => ({ id: "s1", title: "E2E", location: { directory: workspace } }) },
    rpc: { register: async (_t, h) => Object.assign(handlers, h) },
    log: { info() {}, warn() {}, error() {} },
    on: () => () => {},
    scope: { addFinalizer() {} },
  }
  await (server.setup || server.default?.setup)(ctx)
  const wired = { ...handlers }
  const stored = await handlers.settings({})
  const merged = { ...stored, engine: "phonic", ...settings }
  wired.settings = async () => merged
  wired.saveSettings = async () => ({})
  wired.agent = async () => ({ agentID: "a", agentName: "opencode-voice", voice: "grant", sampleRate: 16000, prompt: BASE })
  wired.token = async () => ({ token: "phonic-fake-session-token", expiresAt: "" })
  wired.widget = async (input) => {
    ;(globalThis.__widgetCalls ||= []).push(input)
    return {}
  }
  wired.widgetCommand = async () => {
    globalThis.__widgetPolls = (globalThis.__widgetPolls || 0) + 1
    return {}
  }
  globalThis.__played = []
  if (!keepStorage || !globalThis.localStorage) {
    const mem = new Map()
    globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k), __mem: mem }
  }
  const sessions = (globalThis.__sessions ||= new Map())
  const client = {
    rpc: () => wired,
    session: {
      get: async () => ({ id: "s1", title: "E2E", directory: workspace }),
      create: async (input) => {
        const id = "child-" + (sessions.size + 1)
        sessions.set(id, { title: input.title })
        return { id }
      },
      prompt: async () => ({}),
      context: async ({ sessionID }) => {
        const done = (globalThis.__done || {})[sessionID]
        if (done === undefined) return [{ type: "user" }, { type: "assistant", content: [{ type: "text", text: "working" }] }]
        return [{ type: "user" }, { type: "assistant", time: { completed: Date.now() }, content: [{ type: "text", text: done }] }]
      },
    },
  }
  const { createVoiceStore } = await fresh(await load("src/gui/state.ts", [windowPlugin], true))
  const store = createVoiceStore({ client: () => client, sessionID: () => "s1" })
  return { store, wired, handlers, kv }
}

async function live(s) {
  await waitFor(() => s.store.phase() === "live" && FakePhonicSocket.all.length > 0, 5000, "phase live")
  return FakePhonicSocket.all[FakePhonicSocket.all.length - 1]
}
async function end(s, p) {
  try {
    s.store.stop()
  } catch {}
  await tick(30)
  await (p || Promise.resolve()).catch(() => undefined)
}
const says = (sock) => sock.of("say").map((m) => m.text)
const notes = (sock) => sock.of("add_system_message").map((m) => m.system_message)
const journal = () => JSON.parse(globalThis.localStorage.getItem("phonic-voice.journal.v1") || "[]")
const memory = () => JSON.parse(globalThis.localStorage.getItem("phonic-voice.memory.v1") || "[]")
async function assistantSays(sock, pieces, { finish = true } = {}) {
  sock.emit({ type: "assistant_started_speaking" })
  for (const text of pieces) {
    sock.emit({ type: "audio_chunk", audio: "AAAA", text })
    await tick(20)
  }
  if (finish) sock.emit({ type: "assistant_finished_speaking" })
  await tick(160)
}
async function userSays(sock, words) {
  sock.emit({ type: "user_started_speaking" })
  for (const w of words.split(" ")) sock.emit({ type: "input_text", text: w })
  sock.emit({ type: "user_finished_speaking" })
  await tick(30)
}

// ---------- runner ----------
for (const m of ["log", "warn", "error", "info", "debug"]) {
  console["__orig_" + m] = console[m]
  console[m] = (...a) => captured.push(a.map(String).join(" "))
}
const restore = () => {
  for (const m of ["log", "warn", "error", "info", "debug"]) console[m] = console["__orig_" + m]
}
async function check(label, fn) {
  const ev = []
  const before = captured.length
  try {
    await fn((x) => ev.push(x))
    if (captured.slice(before).some((l) => l.includes("phonic-fake-session-token"))) throw new Error("the session token appeared in the console")
    evidence.push({ label, ok: true, ev })
  } catch (error) {
    evidence.push({ label, ok: false, ev, error: String((error && error.stack) || error) })
  }
}
const assert = (c, m) => {
  if (!c) throw new Error(m || "assertion failed")
}

;(async () => {
  await check("P1 CONFIG: Phonic's config carries the base prompt plus the Phonic persona (plain/short, no tool narration, job results, honest screen), never the Grok or Gemini persona; 31 tools; no welcome override", async (note) => {
    FakePhonicSocket.all = []
    const s = await scenario()
    const p = s.store.start("s1")
    const sock = await live(s)
    const config = sock.of("config")[0]
    const sys = config.system_prompt
    note(`agent=${config.agent}; system prompt ${sys.length} chars; tools=${config.tools.length}; url has token param: ${sock.url.includes("session_token=")}`)
    assert(s.store.engine() === "phonic", "engine " + s.store.engine())
    assert(sys.startsWith(BASE), "base prompt not first")
    for (const want of ["Rules for this call:", "Talk plain, simple, short and direct", "Go technical only when he asks", "Do not narrate your tool calls", "The app tells you when a job finishes", "nothing streams his screen to you", "never that you watched"]) assert(sys.includes(want), "persona lacks: " + want)
    for (const not of ["Rules for this engine:", "He uses push-to-talk", "[App narration]", "[App result]"]) assert(!sys.includes(not), "another engine's persona leaked: " + not)
    assert(sys.split("Rules for this call:").length === 2, "persona appended twice")
    assert(config.tools.length === 31, "tools " + config.tools.length)
    assert(!("welcome_message" in config), "welcome override sent")
    assert(s.store.pushToTalk() === false, "push-to-talk on Phonic")
    await end(s, p)
  })

  await check("P2 GLUE: reply pieces spoken around a tool call get their space back in captions and the journal ('did.There's' -> 'did. There's'); file.ts / v1.2 untouched", async (note) => {
    FakePhonicSocket.all = []
    const s = await scenario()
    const p = s.store.start("s1")
    const sock = await live(s)
    await userSays(sock, "what did the subagent do")
    await assistantSays(sock, ["Let me check what the subagent actually did.", "There's a fresh run in file.ts on v1.2.", "Good news...", "It finished."])
    const line = s.store.captions().filter((c) => c.role === "assistant").pop().text
    note("caption: " + line)
    assert(line.includes("did. There's") && line.includes("news... It finished") && line.includes("file.ts on v1.2."), "glued: " + line)
    await end(s, p)
    const turn = journal()[0].turns.filter((t) => t.role === "assistant").pop().text
    assert(turn.includes("did. There's"), "journal glued: " + turn)
  })

  await check("P3 DUPLICATE: the caller keeps talking while a short app line ('Reading a file.') plays; the grown turn replaces the first one (captions + journal: one user line, the full text, before the app line)", async (note) => {
    FakePhonicSocket.all = []
    const s = await scenario()
    const p = s.store.start("s1")
    const sock = await live(s)
    const first = "yeah I want you to handle it end to end and study everything"
    const more = "and create a really comprehensive one minute video"
    sock.emit({ type: "user_started_speaking" })
    for (const w of first.split(" ")) sock.emit({ type: "input_text", text: w })
    sock.emit({ type: "user_finished_speaking" })
    await tick(30)
    // The app's progress line is spoken while the caller is still talking (Phonic says it word for word).
    sock.emit({ type: "assistant_started_speaking" })
    sock.emit({ type: "audio_chunk", audio: "AAAA", text: "Reading a file." })
    await tick(150)
    for (const w of more.split(" ")) sock.emit({ type: "input_text", text: w })
    await tick(30)
    sock.emit({ type: "assistant_finished_speaking" })
    await tick(30)
    sock.emit({ type: "user_finished_speaking" })
    await tick(60)
    const caps = s.store.captions()
    note("captions: " + caps.map((c) => `${c.role}${c.final ? "" : "(partial)"}: ${c.text.slice(0, 40)}`).join(" | "))
    const users = caps.filter((c) => c.role === "user")
    assert(users.length === 1, "user caption lines: " + users.length)
    assert(users[0].text === `${first} ${more}` && users[0].final, "user caption text: " + users[0].text)
    assert(caps.findIndex((c) => c.role === "user") < caps.findIndex((c) => c.text === "Reading a file."), "user line not before the app line")
    await end(s, p)
    const turns = journal()[0].turns
    note("journal: " + turns.map((t) => `${t.role}: ${t.text.slice(0, 30)}`).join(" | "))
    const ju = turns.filter((t) => t.role === "user")
    assert(ju.length === 1 && ju[0].text === `${first} ${more}`, "journal user turns: " + JSON.stringify(ju.map((t) => t.text)))
  })

  await check("P4 NO OVER-COLLAPSE: two different turns, and the same short answer said twice with a reply between, stay separate lines", async (note) => {
    FakePhonicSocket.all = []
    const s = await scenario()
    const p = s.store.start("s1")
    const sock = await live(s)
    await userSays(sock, "is docker up")
    await tick(1300)
    await assistantSays(sock, ["It is up."])
    await userSays(sock, "is docker up")
    await tick(1300)
    await assistantSays(sock, ["Still up."])
    await userSays(sock, "start the render")
    await tick(1300)
    await end(s, p)
    const ju = journal()[0].turns.filter((t) => t.role === "user").map((t) => t.text)
    note("journal user turns: " + JSON.stringify(ju))
    assert(ju.length === 3, "turns " + ju.length)
  })

  await check("P5 JOB RESULT QUEUED: a spawn_task job that finishes while the voice is talking is noted at once and spoken word for word once the call is quiet (not dropped); one line per job", async (note) => {
    FakePhonicSocket.all = []
    globalThis.__done = {}
    const s = await scenario()
    const p = s.store.start("s1")
    const sock = await live(s)
    sock.emit({ type: "tool_call", tool_call_id: "t1", tool_name: "spawn_task", parameters: { text: "Render the Grok ad" } })
    await waitFor(() => sock.of("tool_call_output").length === 1, 3000, "spawn output")
    const child = sock.of("tool_call_output")[0].output.session
    // The voice starts a long reply; the job finishes in the middle of it.
    sock.emit({ type: "assistant_started_speaking" })
    sock.emit({ type: "audio_chunk", audio: "AAAA", text: "Both agents are off and digging in." })
    globalThis.__done[child] = "The ad rendered to Downloads, 60 seconds."
    await waitFor(() => notes(sock).some((n) => n.includes("finished")), 8000, "job noted")
    await tick(2500)
    const early = says(sock).filter((t) => t.includes("finished"))
    note("while speaking: notes=" + notes(sock).length + ", spoken job lines=" + early.length)
    assert(early.length === 0, "spoken over the voice")
    sock.emit({ type: "assistant_finished_speaking" })
    await waitFor(() => says(sock).some((t) => t.includes("finished")), 4000, "job spoken after quiet")
    const line = says(sock).find((t) => t.includes("finished"))
    note("spoken: " + line)
    assert(line === 'The job "Render the Grok ad" finished. The ad rendered to Downloads, 60 seconds.', "line: " + line)
    await tick(1000)
    assert(says(sock).filter((t) => t.includes("finished")).length === 1, "spoken twice")
    await end(s, p)
  })

  await check("P6 CARRY: an unfinished job and an unheard result are kept when he hangs up, in Phonic's own slot (not Grok's or Gemini's); the next Phonic call speaks the result and keeps watching the job", async (note) => {
    FakePhonicSocket.all = []
    globalThis.__done = {}
    let s = await scenario()
    let p = s.store.start("s1")
    let sock = await live(s)
    sock.emit({ type: "tool_call", tool_call_id: "a", tool_name: "spawn_task", parameters: { text: "Job A quick" } })
    sock.emit({ type: "tool_call", tool_call_id: "b", tool_name: "spawn_task", parameters: { text: "Job B long" } })
    await waitFor(() => sock.of("tool_call_output").length === 2, 3000, "two spawns")
    const [a, b] = sock.of("tool_call_output").map((m) => m.output.session)
    sock.emit({ type: "assistant_started_speaking" })
    sock.emit({ type: "audio_chunk", audio: "AAAA", text: "Working on both." })
    globalThis.__done[a] = "A is done."
    await waitFor(() => notes(sock).some((n) => n.includes("Job A")), 8000, "A noted")
    await end(s, p)
    const keys = [...globalThis.localStorage.__mem.keys()].filter((k) => k.includes("carry"))
    note("carry keys after hang-up: " + JSON.stringify(keys))
    assert(keys.length === 1 && keys[0] === "phonic-voice:phonic-carry:s1", "carry slot: " + keys)
    const carried = JSON.parse(globalThis.localStorage.getItem(keys[0]))
    assert(carried.results.length === 1 && carried.results[0].text.includes("A is done.") && carried.jobs.length === 1 && carried.jobs[0].id === b, "carried: " + JSON.stringify(carried))
    // Next call.
    FakePhonicSocket.all = []
    s = await scenario({ keepStorage: true })
    p = s.store.start("s1")
    sock = await live(s)
    await waitFor(() => says(sock).some((t) => t.includes("A is done.")), 4000, "carried result spoken")
    note("next call said: " + says(sock).find((t) => t.includes("A is done.")))
    assert(says(sock).some((t) => t.startsWith('(From before this call) The job "Job A quick" finished.')), "prefix")
    assert(globalThis.localStorage.getItem("phonic-voice:phonic-carry:s1") === null, "slot not cleared")
    globalThis.__done[b] = "B is done."
    await waitFor(() => says(sock).some((t) => t.includes("B is done.")), 9000, "carried job watched and told")
    note("then: " + says(sock).find((t) => t.includes("B is done.")))
    await end(s, p)
  })

  await check("P7 MEMORY: hanging up a Phonic call saves where it stopped ('you last asked ... I last said ...'), not 'you opened with'", async (note) => {
    FakePhonicSocket.all = []
    const s = await scenario()
    const p = s.store.start("s1")
    const sock = await live(s)
    await userSays(sock, "pick up where you left off")
    await tick(1300)
    await assistantSays(sock, ["Picking up where we stopped."])
    await userSays(sock, "check if docker is running before the render")
    await tick(1300)
    await assistantSays(sock, ["Docker is up and the stack is healthy."])
    await end(s, p)
    const facts = memory().map((f) => f.text)
    note("memory: " + JSON.stringify(facts))
    assert(facts.length === 1, "facts " + facts.length)
    assert(facts[0].includes("you last asked: check if docker is running before the render") && facts[0].includes("I last said: Docker is up and the stack is healthy."), facts[0])
    assert(!facts.some((f) => f.includes("opened with")), "opened-with fact saved")
  })

  await check("P11 GREETING: a first Phonic call sends no welcome override (the agent's own welcome plays); after a call with history the next one sends config.welcome_message = where it stopped, generate_welcome_message false, nothing else changed; a reconnect sends no second config", async (note) => {
    FakePhonicSocket.all = []
    let s = await scenario()
    let p = s.store.start("s1")
    let sock = await live(s)
    const first = sock.of("config")[0]
    note("call with no history: welcome_message sent = " + ("welcome_message" in first) + ", generate_welcome_message sent = " + ("generate_welcome_message" in first))
    assert(!("welcome_message" in first) && !("generate_welcome_message" in first), "welcome sent on a first call")
    await userSays(sock, "check if docker is running before the render")
    await tick(1300)
    await assistantSays(sock, ["Docker is up and the stack is healthy."])
    await end(s, p)
    // A call placed within 30 s of the last one resumes it (no config, no greeting); make this one a later call.
    const calls = journal()
    for (const c of calls) {
      c.startedAt -= 120_000
      if (c.endedAt) c.endedAt -= 120_000
    }
    globalThis.localStorage.setItem("phonic-voice.journal.v1", JSON.stringify(calls))
    FakePhonicSocket.all = []
    s = await scenario({ keepStorage: true })
    p = s.store.start("s1")
    sock = await live(s)
    const second = sock.of("config")[0]
    note("call after history: welcome_message = " + JSON.stringify(second.welcome_message) + ", generate_welcome_message = " + second.generate_welcome_message)
    assert(second.welcome_message === "Back. Last thing: Docker is up and the stack is healthy. Pick up from there?", "welcome: " + second.welcome_message)
    assert(second.generate_welcome_message === false, "generate_welcome_message " + second.generate_welcome_message)
    const strip = (c) => {
      const { welcome_message, generate_welcome_message, system_prompt, ...rest } = c
      return rest
    }
    assert(JSON.stringify(strip(second)) === JSON.stringify(strip(first)), "config changed beyond the welcome and the prompt")
    assert(second.system_prompt.startsWith(first.system_prompt.split("\n\n")[0]), "system prompt base changed")
    // A dropped socket reconnects without a second config (so no second greeting).
    sock.serverClose(1006, "")
    await waitFor(() => FakePhonicSocket.all.length >= 2, 4000, "reconnect socket")
    await tick(200)
    const again = FakePhonicSocket.all.slice(1).flatMap((x) => x.of("config"))
    note("configs sent on the reconnect socket: " + again.length)
    assert(again.length === 0, "reconnect re-sent a config")
    await end(s, p)
  })

  await check("P12 NO CALL CARD: a whole call (connect, talk, hang up) never asks for the floating card, and the server answers a card request without starting anything; the panel still gets captions", async (note) => {
    FakePhonicSocket.all = []
    globalThis.__widgetCalls = []
    globalThis.__widgetPolls = 0
    const s = await scenario({ settings: { widgetOverlay: true } })
    const p = s.store.start("s1")
    const sock = await live(s)
    await userSays(sock, "hello there how are you")
    await assistantSays(sock, ["I am fine, thank you for asking."])
    await tick(2600)
    note("card requests during the call: " + globalThis.__widgetCalls.length + ", button polls: " + globalThis.__widgetPolls + " (widgetOverlay saved true)")
    assert(s.store.captions().some((c) => c.role === "assistant" && c.text.includes("I am fine")), "captions missing")
    await end(s, p)
    assert(globalThis.__widgetCalls.length === 0, "card requests " + globalThis.__widgetCalls.length)
    assert(globalThis.__widgetPolls === 0, "polls " + globalThis.__widgetPolls)
    const stateFile = path.join(os.tmpdir(), "phonic-voice", "widget-state.json")
    const before = fs.existsSync(stateFile) ? fs.statSync(stateFile).mtimeMs : 0
    const reply = await s.handlers.widget({ active: true, status: "Listening", user: "", assistant: "", muted: false, sharing: false, elapsed: 1, engine: "Phonic" })
    const after = fs.existsSync(stateFile) ? fs.statSync(stateFile).mtimeMs : 0
    note("server widget(active:true) -> " + JSON.stringify(reply) + "; state file touched: " + (after !== before))
    assert(reply && reply.ok === true && after === before, "the server started or wrote a card")
    assert((await s.handlers.widgetCommand({})).command === undefined, "a command came back")
  })

  await check("P8 OUT OF CREDIT: Phonic closing 4013 shows the out-of-credit message, not the API-key one", async (note) => {
    FakePhonicSocket.all = []
    FakePhonicSocket.closeOnConfig = [4013, "Ask the workspace owner to add a payment method."]
    const s = await scenario()
    const p = s.store.start("s1")
    await waitFor(() => s.store.phase() === "failed", 5000, "failed")
    FakePhonicSocket.closeOnConfig = null
    const f = s.store.failure()
    note("failure: " + JSON.stringify(f))
    assert(/out of credit/i.test(f.message) && !/API key|session token/i.test(f.message), f.message)
    await end(s, p)
  })

  await check("P9 OTHER CLOSES unchanged: 4004 still says no capacity, a plain token failure still says check the API key", async (note) => {
    FakePhonicSocket.all = []
    FakePhonicSocket.closeOnConfig = [4004, ""]
    let s = await scenario()
    let p = s.store.start("s1")
    await waitFor(() => s.store.phase() === "failed", 5000, "failed")
    FakePhonicSocket.closeOnConfig = null
    note("4004: " + s.store.failure().message)
    assert(/capacity/i.test(s.store.failure().message), s.store.failure().message)
    await end(s, p)
    s = await scenario()
    s.wired.token = async () => {
      throw new Error("401 unauthorized: no Phonic API key")
    }
    p = s.store.start("s1")
    await waitFor(() => s.store.phase() === "failed", 5000, "failed")
    note("token failure: " + s.store.failure().message)
    assert(/API key/i.test(s.store.failure().message), s.store.failure().message)
    await end(s, p)
  })

  // ---------- call drops (2026-12-10) ----------
  const isReconnect = (sock) => sock.url.includes("reconnect_conv_id=")
  async function nextSocket(after, what) {
    await waitFor(() => FakePhonicSocket.all.length > after && FakePhonicSocket.all[FakePhonicSocket.all.length - 1].readyState === 1, 8000, what)
    return FakePhonicSocket.all[FakePhonicSocket.all.length - 1]
  }
  const endedLines = (from) => captured.slice(from).filter((l) => l.includes("call ended:"))

  await check("D1 REPEATED DROPS: five 1006 drops in one call, each followed by traffic, all reconnect; the call stays live (was: the second drop ended the call)", async (note) => {
    FakePhonicSocket.all = []
    const s = await scenario()
    const p = s.store.start("s1")
    let sock = await live(s)
    for (let i = 1; i <= 5; i++) {
      const n = FakePhonicSocket.all.length
      sock.serverClose(1006, "")
      sock = await nextSocket(n, "reconnect " + i)
      assert(isReconnect(sock), "drop " + i + " did not resume the conversation: " + sock.url.replace(/session_token=[^&]+/, "session_token=X"))
      await waitFor(() => s.store.phase() === "live", 3000, "live after drop " + i)
      sock.emit({ type: "conversation_reconnected" })
      await tick(20)
    }
    note("sockets opened: " + FakePhonicSocket.all.length + ", phase: " + s.store.phase() + ", failure: " + JSON.stringify(s.store.failure() || null))
    assert(s.store.phase() === "live" && !s.store.failure(), "call did not survive")
    const from = captured.length
    await end(s, p)
    const lines = endedLines(from)
    note("end log: " + lines.join(" | "))
    assert(lines.some((l) => /hung up/.test(l) && /saved as: hung-up/.test(l)), "hang-up not logged")
    assert(journal()[0] && journal()[0].ending === "hung-up", "journal ending " + (journal()[0] || {}).ending)
  })

  await check("D2 RESUME EXPIRED THEN DROP: a 4800 on a reconnect starts a fresh conversation, and a later 1006 still reconnects (was: the 4800 used up the only retry)", async (note) => {
    FakePhonicSocket.all = []
    const s = await scenario()
    const p = s.store.start("s1")
    let sock = await live(s)
    let n = FakePhonicSocket.all.length
    sock.serverClose(1006, "")
    sock = await nextSocket(n, "reconnect")
    n = FakePhonicSocket.all.length
    sock.serverClose(4800, "Session not found or expired")
    sock = await nextSocket(n, "fresh conversation")
    assert(!isReconnect(sock), "4800 should start fresh")
    await waitFor(() => sock.of("config").length === 1 && s.store.phase() === "live", 3000, "fresh live")
    await tick(30)
    n = FakePhonicSocket.all.length
    sock.serverClose(1006, "")
    sock = await nextSocket(n, "reconnect after fresh start")
    assert(isReconnect(sock), "the drop after the fresh start did not resume")
    await waitFor(() => s.store.phase() === "live", 3000, "live again")
    note("sockets: " + FakePhonicSocket.all.length + ", phase " + s.store.phase())
    assert(!s.store.failure(), "failure: " + JSON.stringify(s.store.failure()))
    await end(s, p)
  })

  await check("D3 I/O TIMEOUT: Phonic's 4506 mid-call resumes the conversation instead of ending the call", async (note) => {
    FakePhonicSocket.all = []
    const s = await scenario()
    const p = s.store.start("s1")
    let sock = await live(s)
    const n = FakePhonicSocket.all.length
    sock.serverClose(4506, "WebSocket input/output timed out")
    sock = await nextSocket(n, "reconnect after 4506")
    assert(isReconnect(sock), "4506 did not resume")
    await waitFor(() => s.store.phase() === "live", 3000, "live")
    note("phase " + s.store.phase())
    await end(s, p)
  })

  await check("D4 UNRECOVERABLE DROP: three drops in a row with no traffic give up; the call is logged and saved as cut off, not as 'you hung up normally'", async (note) => {
    FakePhonicSocket.all = []
    const s = await scenario()
    const from = captured.length
    const p = s.store.start("s1")
    let sock = await live(s)
    await userSays(sock, "keep going")
    await assistantSays(sock, ["On it."])
    for (let i = 1; i <= 4; i++) {
      const n = FakePhonicSocket.all.length
      sock.serverClose(1006, "")
      if (i === 4) break
      sock = await nextSocket(n, "reconnect " + i)
    }
    await waitFor(() => s.store.phase() === "failed", 8000, "failed")
    const f = s.store.failure()
    const lines = endedLines(from)
    note("failure: " + f.message)
    note("end log: " + lines.join(" | "))
    note("journal ending: " + journal()[0].ending)
    assert(/connection to Phonic was lost/.test(f.message), f.message)
    assert(lines.length === 1 && /failure connection_lost/.test(lines[0]) && /saved as: disconnected/.test(lines[0]), "drop not logged once")
    assert(journal()[0].ending === "disconnected", "journal ending " + journal()[0].ending)
    assert(captured.slice(from).some((l) => l.includes("giving up after close 1006")), "give-up not logged")
    await end(s, p)
  })

  await check("D5 START FAILURE is saved as failed (4013 out of credit), and the log says why", async (note) => {
    FakePhonicSocket.all = []
    FakePhonicSocket.closeOnConfig = [4013, "Ask the workspace owner to add a payment method."]
    const s = await scenario()
    const from = captured.length
    const p = s.store.start("s1")
    await waitFor(() => s.store.phase() === "failed", 5000, "failed")
    FakePhonicSocket.closeOnConfig = null
    const lines = endedLines(from)
    note("end log: " + lines.join(" | "))
    assert(lines.length === 1 && /4013/.test(lines[0]) && /saved as: failed/.test(lines[0]), "start failure not logged once as failed")
    assert(journal()[0].ending === "failed", "journal ending " + journal()[0].ending)
    await end(s, p)
  })

  await check("P10 NO TOKEN in any console line", async (note) => {
    note("console lines captured: " + captured.length)
    assert(!captured.some((l) => l.includes("phonic-fake-session-token")), "token in console")
  })

  restore()
  if (process.env.E2E_DEBUG) for (const l of captured) console.log("  [console] " + l.slice(0, 300))
  let failed = 0
  for (const e of evidence) {
    console.log((e.ok ? "ok   " : "FAIL ") + e.label)
    for (const line of e.ev) console.log("       - " + line)
    if (!e.ok) {
      failed++
      console.log("       ! " + e.error.split("\n").slice(0, 3).join(" / "))
    }
  }
  console.log(`\n${evidence.length - failed}/${evidence.length} passed, ${failed} failed  [phonic e2e]`)
  fs.rmSync(tmp, { recursive: true, force: true })
  process.exit(failed ? 1 : 0)
})().catch((e) => {
  restore()
  console.error(e)
  process.exit(2)
})
