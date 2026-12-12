/**
 * End-to-end, offline, for the Gemini r3 port: the real window store
 * (src/gui/state.ts) -> the real RPC handlers (src/index.ts, registered through
 * ctx.rpc.register; geminiToken mints through a stubbed fetch) -> the real Gemini
 * engine (src/voice/gemini.ts) -> a fake Gemini Live server (tests/lib/fake-gemini.cjs).
 * The same path the Call button takes.
 *
 * Faked edges only: fetch (Google's auth_tokens endpoint), WebSocket, the
 * microphone and speaker, the coding-session bridge's wait, and Phonic's own
 * cloud RPCs. No key, no network, no cost.
 *
 *   node tests/test-gemini-e2e.cjs
 */
const { build } = require("esbuild")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { pathToFileURL } = require("url")
const { FakeGemini, waitFor } = require("./lib/fake-gemini.cjs")

const ROOT = path.resolve(process.env.GEMINI_PLUGIN_DIR || path.join(__dirname, ".."))
const NM = [path.join(ROOT, "node_modules")]
const KEY = "AIzaFAKE-gemini-e2e-key-0123456789"
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))
const evidence = []
const captured = []

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-e2e-"))
const workspace = path.join(tmp, "workspace")
fs.mkdirSync(workspace)
fs.writeFileSync(path.join(workspace, "README.md"), "# Demo project\nHello from the gemini e2e README.\n")
process.env.PHONIC_DOWNLOADS = path.join(tmp, "downloads")
fs.mkdirSync(process.env.PHONIC_DOWNLOADS)
for (const n of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"]) delete process.env[n]
process.env.GEMINI_API_KEY = KEY

let minted = 0
globalThis.fetch = async (url, init = {}) => {
  const u = String(url)
  if (!u.startsWith("https://generativelanguage.googleapis.com/v1alpha/auth_tokens?key=")) throw new TypeError("network blocked in test: " + u)
  minted += 1
  return { ok: true, status: 200, json: async () => ({ name: "auth_tokens/fake-" + minted }), text: async () => "" }
}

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
      // The window runs Solid's client build (reactive memos); the server half runs Node's.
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
    // Phonic's engine is not under test (and must not be touched): a stub.
    b.onResolve({ filter: /voice\/phonic$/ }, (a) => ({ path: a.path, namespace: "phonic-stub" }))
    b.onLoad({ filter: /.*/, namespace: "phonic-stub" }, () => ({
      loader: "js",
      contents: `export const startCall = (options) => { (globalThis.__phonic ||= []).push(options); return { end() {}, sendAudio() {}, say() {}, mute() {}, applyVoice() {}, note() {}, conversationId() { return null }, resumeHandle() { return null } } }`,
    }))
    b.onResolve({ filter: /voice\/bridge$/ }, (a) => ({ path: a.path, namespace: "bridge-stub" }))
    b.onLoad({ filter: /.*/, namespace: "bridge-stub" }, () => ({
      loader: "js",
      contents: `
        export async function askSession(input) {
          const mode = globalThis.__ask || "answer"
          if (mode === "timeout") return { timedOut: true, text: "" }
          return { timedOut: false, text: globalThis.__askText || "The answer." }
        }
        export function speakable(t) { return String(t || "") }
        export function loose(t) { return String(t || "") }`,
    }))
    b.onResolve({ filter: /voice\/audio$/ }, (a) => ({ path: a.path, namespace: "audio-stub" }))
    b.onLoad({ filter: /.*/, namespace: "audio-stub" }, () => ({
      loader: "js",
      contents: `
        const zero = () => 0
        export async function startMicrophone(onFrame) { globalThis.__mic = onFrame; return { stop() {}, setMuted() {}, level: () => globalThis.__micLevel || 0 } }
        export function createPlayer() {
          return new Proxy({}, { get: (_, k) => {
            if (k === "then") return undefined
            if (k === "push") return (c) => { (globalThis.__played ||= []).push(c) }
            if (k === "flush") return () => { globalThis.__flushed = (globalThis.__flushed || 0) + 1 }
            if (k === "state") return () => "running"
            return () => 0
          } })
        }
        export async function listInputDevices() { return [] }`,
    }))
  },
}

async function scenario({ settings = {}, keepStorage = false, kv: sharedKv, seed } = {}) {
  const server = (await fresh(await load("src/index.ts"))).default
  // A shared kv is the plugin's saved data surviving a restart; `seed` is data saved before this port.
  const kv = sharedKv || new Map()
  if (seed) for (const [k, v] of Object.entries(seed)) kv.set(k, v)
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
  const wired = {}
  for (const name of Object.keys(handlers)) {
    wired[name] = async (input) => {
      try {
        return await handlers[name](input)
      } catch (error) {
        const e = new Error("Request failed with status 500")
        e.cause = String(error && error.message)
        throw e
      }
    }
  }
  const stored = await handlers.settings({})
  const merged = { ...stored, engine: "gemini", ...settings }
  wired.settings = async () => merged
  wired.saveSettings = async () => ({})
  wired.agent = async () => ({ agentID: "a", agentName: "voice", voice: "grant", sampleRate: 16000, prompt: "" })
  wired.token = async () => ({ token: "phonic-fake", expiresAt: "" })
  wired.widget = async () => ({})
  wired.widgetCommand = async () => ({})
  wired.geminiFallbackReady = async () => ({ phonicKey: false })
  globalThis.__played = []
  globalThis.__flushed = 0
  globalThis.__mic = undefined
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
    await fn((s) => ev.push(s))
    if (captured.slice(before).some((l) => l.includes(KEY))) throw new Error("the Google API key appeared in the console")
    evidence.push({ label, ok: true, ev })
  } catch (error) {
    evidence.push({ label, ok: false, ev, error: String((error && error.stack) || error) })
  }
}
const assert = (c, m) => {
  if (!c) throw new Error(m || "assertion failed")
}
const frame = (n) => Buffer.alloc(640, n).toString("base64")
const PTT = { geminiTurnTaking: "ptt" }

async function live(s, fake, index = 0) {
  await waitFor(() => s.store.phase() === "live" && fake.sockets[index] && fake.sockets[index].of("setup").length === 1, 5000, "phase live")
  return fake.sockets[index]
}
/** The greeting (narration) has been spoken and the turn is over. */
async function settled(s, sock) {
  await waitFor(() => sock.clientTexts().some((t) => t.startsWith("[App narration")), 3000, "greeting sent")
  await waitFor(() => s.store.activity() === "quiet", 3000, "quiet after greeting")
  await tick(30)
}
async function end(s, fake, p) {
  try {
    s.store.stop()
  } catch {}
  await tick(20)
  fake.uninstall()
  await p.catch(() => undefined)
}
async function hold(s, frames, ms = 260) {
  s.store.pttPress()
  const each = Math.max(1, Math.floor(ms / frames))
  for (let i = 0; i < frames; i++) {
    globalThis.__mic(frame(9))
    await tick(each)
  }
}
const results = (sock) => sock.clientTexts().filter((t) => t.startsWith("[App result"))

/** Every audioStreamEnd the client sent on any socket of this fake server. */
const streamEnds = (fake) => fake.sockets.reduce((n, k) => n + k.realtime("audioStreamEnd").length, 0)
/**
 * Drives the store's quiet-mic backstop (a 250 ms tick; patient needs 6 quiet
 * ticks after speech): loud mic for a moment, then silence for ~2.5 s.
 */
async function quietMicBackstop() {
  globalThis.__micLevel = 0.3
  await tick(800)
  globalThis.__micLevel = 0
  await tick(2500)
}

;(async () => {
  const tools = []
  await check("A1 SETUP (push-to-talk): the r3 persona, the 31 tools, manual activity and the history cap reach Gemini's setup", async (note) => {
    const fake = new FakeGemini().install()
    const s = await scenario({ settings: PTT })
    const p = s.store.start("s1")
    const sock = await live(s, fake)
    const setup = sock.of("setup")[0].setup
    const sys = setup.systemInstruction.parts[0].text
    const decl = setup.tools[0].functionDeclarations
    for (const d of decl) tools.push(d.name)
    note(`model=${setup.model}; system prompt ${sys.length} chars; tools=${decl.length}`)
    assert(setup.model === "models/gemini-4-live", setup.model)
    for (const want of ["Talk plain, simple, short and direct", "say nothing before it: no filler", "Be honest about what you can perceive", "He uses push-to-talk: each turn you hear is complete", "[App result]", "[App narration]", "What you can do (pick the lightest tool that answers):"]) assert(sys.includes(want), "persona lacks: " + want)
    assert(!/say a two-to-four word filler/.test(sys), "the old filler rule was sent")
    assert(decl.length === 31, "tools " + decl.length)
    const missing = decl.map((d) => d.name).filter((n) => !sys.includes(n))
    note("capability map names every declared tool: " + (missing.length === 0) + (missing.length ? " missing " + missing : ""))
    assert(missing.length === 0, "persona does not name: " + missing.join(", "))
    note("realtimeInputConfig=" + JSON.stringify(setup.realtimeInputConfig) + "; contextWindowCompression=" + JSON.stringify(setup.contextWindowCompression))
    assert(setup.realtimeInputConfig.automaticActivityDetection.disabled === true, "VAD not disabled")
    assert(setup.contextWindowCompression.triggerTokens === 20000 && setup.contextWindowCompression.slidingWindow.targetTokens === 12000, "history cap")
    const behaviors = decl.reduce((a, d) => ((a[d.behavior] = (a[d.behavior] || 0) + 1), a), {})
    note("tool behaviour: " + JSON.stringify(behaviors) + " (minimal thinking keeps BLOCKING sync tools)")
    assert(behaviors.BLOCKING > 0 && behaviors.NON_BLOCKING > 0, "behaviours")
    assert(!("thinkingConfig" in setup.generationConfig), "thinking above minimal was sent")
    assert(s.store.pushToTalk() === true, "store.pushToTalk() false")
    assert(!sock.url.includes(KEY) && !sock.rawSent.join("").includes(KEY), "API key reached the socket")
    await end(s, fake, p)
  })

  await check("A2 SETUP (hands-free, saved 'patient'): patient detection kept, persona says 'let him finish', mic streams with no activity framing", async (note) => {
    const fake = new FakeGemini().install()
    const s = await scenario({ settings: { geminiTurnTaking: "patient" } })
    const p = s.store.start("s1")
    const sock = await live(s, fake)
    const setup = sock.of("setup")[0].setup
    const sys = setup.systemInstruction.parts[0].text
    note("realtimeInputConfig=" + JSON.stringify(setup.realtimeInputConfig))
    assert(setup.realtimeInputConfig.automaticActivityDetection.endOfSpeechSensitivity === "END_SENSITIVITY_LOW", "not patient")
    assert(!setup.realtimeInputConfig.automaticActivityDetection.disabled, "disabled on hands-free")
    assert(sys.includes("Let him finish") && !sys.includes("He uses push-to-talk"), "hands-free persona line")
    assert(s.store.pushToTalk() === false, "pushToTalk on hands-free")
    await settled(s, sock)
    for (let i = 0; i < 10; i++) globalThis.__mic(frame(5))
    await waitFor(() => sock.realtime("audio").length >= 10, 2000, "streamed audio")
    note("hands-free: " + sock.realtime("audio").length + " frames streamed, activityStart sent: " + sock.realtime("activityStart").length)
    assert(sock.realtime("activityStart").length === 0, "activityStart on hands-free")
    await end(s, fake, p)
  })

  await check("A3 SETUP (push-to-talk is the default, no turn-taking saved): manual activity, PTT persona, hold button on", async (note) => {
    const fake = new FakeGemini().install()
    const s = await scenario()
    const p = s.store.start("s1")
    const sock = await live(s, fake)
    const setup = sock.of("setup")[0].setup
    const sys = setup.systemInstruction.parts[0].text
    note("realtimeInputConfig=" + JSON.stringify(setup.realtimeInputConfig))
    assert(setup.realtimeInputConfig.automaticActivityDetection.disabled === true, "default is not push-to-talk")
    assert(sys.includes("He uses push-to-talk") && !sys.includes("Let him finish"), "default persona is not the push-to-talk one")
    assert(s.store.pushToTalk() === true, "store.pushToTalk() false by default")
    await end(s, fake, p)
  })

  await check("A4 SETTINGS (real saveSettings/settings handlers in src/index.ts): geminiIdleMinutes 7 saved and read back; 45 -> 30; -2 -> 0; unset -> 3; Grok's idle untouched; turn-taking unset -> ptt, saved patient kept", async (note) => {
    const server = (await fresh(await load("src/index.ts"))).default
    const kv = new Map()
    const h = {}
    await (server.setup || server.default?.setup)({
      storage: { get: async (k) => kv.get(k), set: async (k, v) => void kv.set(k, v), delete: async (k) => void kv.delete(k) },
      location: { directory: workspace },
      session: { get: async () => ({ id: "s1", title: "E2E", location: { directory: workspace } }) },
      rpc: { register: async (_t, x) => Object.assign(h, x) },
      log: { info() {}, warn() {}, error() {} },
      on: () => () => {},
      scope: { addFinalizer() {} },
    })
    const fresh0 = await h.settings({})
    note("nothing saved: geminiTurnTaking=" + fresh0.geminiTurnTaking + ", geminiIdleMinutes=" + fresh0.geminiIdleMinutes)
    assert(fresh0.geminiTurnTaking === "ptt", "default turn-taking " + fresh0.geminiTurnTaking)
    assert(fresh0.geminiIdleMinutes === 3, "default idle " + fresh0.geminiIdleMinutes)
    await h.saveSettings({ ...fresh0, geminiIdleMinutes: 7, grokIdleMinutes: 5 })
    let got = await h.settings({})
    note("saved geminiIdleMinutes=7 -> " + got.geminiIdleMinutes + "; grokIdleMinutes=5 -> " + got.grokIdleMinutes)
    assert(got.geminiIdleMinutes === 7, "geminiIdleMinutes not saved: " + got.geminiIdleMinutes)
    assert(got.grokIdleMinutes === 5, "grok idle changed")
    await h.saveSettings({ ...got, geminiIdleMinutes: 45 })
    got = await h.settings({})
    assert(got.geminiIdleMinutes === 30, "45 not capped: " + got.geminiIdleMinutes)
    await h.saveSettings({ ...got, geminiIdleMinutes: -2 })
    got = await h.settings({})
    assert(got.geminiIdleMinutes === 0, "-2 not floored: " + got.geminiIdleMinutes)
    await h.saveSettings({ ...got, geminiTurnTaking: "patient" })
    got = await h.settings({})
    assert(got.geminiTurnTaking === "patient", "saved patient lost: " + got.geminiTurnTaking)
    // The RPC contract's Settings schema must list the field, or the host drops it before the handler sees it.
    const rpc = fs.readFileSync(path.join(ROOT, "src/rpc.ts"), "utf8")
    const schema = rpc.slice(rpc.indexOf("const Settings = Schema.toStandardSchemaV1("), rpc.indexOf("const Empty = Schema.toStandardSchemaV1("))
    assert(/geminiIdleMinutes: Schema\.optionalKey\(Schema\.Number\)/.test(schema), "rpc Settings schema lacks geminiIdleMinutes")
    const S = require("effect/Schema")
    const fields = {}
    for (const m of schema.matchAll(/^\s+(\w+): Schema\.(?:optionalKey\()?Schema\.(String|Number|Boolean|Int)/gm)) fields[m[1]] = m[2] === "String" ? S.String : m[2] === "Boolean" ? S.Boolean : S.Number
    const decoded = S.decodeUnknownSync(S.Struct(Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, S.optionalKey(v)]))))({ voice: "grant", geminiIdleMinutes: 7 })
    note("rpc Settings schema keys: " + Object.keys(fields).length + "; decode keeps geminiIdleMinutes=" + decoded.geminiIdleMinutes)
    assert(decoded.geminiIdleMinutes === 7, "rpc schema strips geminiIdleMinutes")
  })

  // The laptop's real saved state before this port: engine grok, Grok push-to-talk, Gemini hands-free "patient", no marker.
  const PRE_PORT = { voice: "grant", speed: 1, language: "en", maxMinutes: 0, engine: "grok", grokTurnMode: "ptt", grokVoice: "eve", pttKey: "Space", grokIdleMinutes: 3, geminiTurnTaking: "patient", geminiVoice: "Puck" }

  await check("A5 MIGRATION: 'patient' (or 'snappy') saved before the port reads as push-to-talk, the stored value is not rewritten, other settings keep, and the first Gemini call is push-to-talk", async (note) => {
    for (const old of ["patient", "snappy"]) {
      const kv = new Map()
      kv.set("settings", { ...PRE_PORT, geminiTurnTaking: old })
      const fake = new FakeGemini().install()
      const s = await scenario({ kv })
      const got = await s.handlers.settings({})
      note(`saved ${old} (no marker) -> geminiTurnTaking=${got.geminiTurnTaking}; engine=${got.engine}, grokTurnMode=${got.grokTurnMode}, grokIdleMinutes=${got.grokIdleMinutes}; stored value still ${kv.get("settings").geminiTurnTaking}`)
      assert(got.geminiTurnTaking === "ptt", `${old} not migrated: ` + got.geminiTurnTaking)
      assert(got.engine === "grok" && got.grokTurnMode === "ptt" && got.grokIdleMinutes === 3 && got.geminiVoice === "Puck", "other saved settings changed")
      assert(kv.get("settings").geminiTurnTaking === old && !("geminiTurnTakingChosen" in kv.get("settings")), "stored data was rewritten by a read")
      const p = s.store.start("s1")
      const sock = await live(s, fake)
      const setup = sock.of("setup")[0].setup
      assert(setup.realtimeInputConfig.automaticActivityDetection.disabled === true, "first Gemini call is not push-to-talk")
      assert(s.store.pushToTalk() === true, "store not push-to-talk")
      await end(s, fake, p)
    }
  })

  await check("A6 MIGRATION sticks once chosen: an unrelated save keeps push-to-talk; choosing 'patient' afterwards is honored by settings, by a restarted server and by the next call; 'snappy' too; a saved marker plus 'patient' is never overridden", async (note) => {
    const kv = new Map()
    kv.set("settings", { ...PRE_PORT })
    let s = await scenario({ kv })
    // 1. An unrelated save (speed) from the settings page: the page shows push-to-talk, so push-to-talk is what is kept.
    const shown = await s.handlers.settings({})
    await s.handlers.saveSettings({ ...shown, speed: 1.5 })
    let got = await s.handlers.settings({})
    note(`after an unrelated save: geminiTurnTaking=${got.geminiTurnTaking}, speed=${got.speed}, marker=${kv.get("settings").geminiTurnTakingChosen}`)
    assert(got.geminiTurnTaking === "ptt" && got.speed === 1.5, "unrelated save changed turn-taking")
    // 2. A deliberate choice of hands-free.
    await s.handlers.saveSettings({ ...got, geminiTurnTaking: "patient" })
    got = await s.handlers.settings({})
    assert(got.geminiTurnTaking === "patient", "deliberate patient lost: " + got.geminiTurnTaking)
    // 3. After a restart (a fresh server over the same saved data) and on the next call.
    const fake = new FakeGemini().install()
    s = await scenario({ kv })
    got = await s.handlers.settings({})
    assert(got.geminiTurnTaking === "patient", "patient lost after a restart: " + got.geminiTurnTaking)
    const p = s.store.start("s1")
    const sock = await live(s, fake)
    const det = sock.of("setup")[0].setup.realtimeInputConfig.automaticActivityDetection
    note("restart + call: automaticActivityDetection=" + JSON.stringify(det))
    assert(!det.disabled && det.endOfSpeechSensitivity === "END_SENSITIVITY_LOW", "chosen patient did not give hands-free patient")
    assert(s.store.pushToTalk() === false, "store push-to-talk with patient chosen")
    await end(s, fake, p)
    // 4. Snappy, and back to push-to-talk.
    await s.handlers.saveSettings({ ...got, geminiTurnTaking: "snappy" })
    assert((await s.handlers.settings({})).geminiTurnTaking === "snappy", "snappy lost")
    await s.handlers.saveSettings({ ...got, geminiTurnTaking: "ptt" })
    assert((await s.handlers.settings({})).geminiTurnTaking === "ptt", "back to ptt lost")
    // 5. Data that already carries the marker is taken at its word.
    const kv2 = new Map()
    kv2.set("settings", { ...PRE_PORT, geminiTurnTaking: "patient", geminiTurnTakingChosen: true })
    s = await scenario({ kv: kv2 })
    assert((await s.handlers.settings({})).geminiTurnTaking === "patient", "marked patient overridden")
    note("saved patient with the marker is kept; ptt, snappy and patient each round-trip")
  })

  await check("B1 PTT: nothing is sent while not held; press -> activityStart + 260 ms pre-roll + held audio; release -> 200 ms tail -> activityEnd; never audioStreamEnd; reply plays and is captioned", async (note) => {
    const fake = new FakeGemini().install()
    const s = await scenario({ settings: PTT })
    const p = s.store.start("s1")
    const sock = await live(s, fake)
    await settled(s, sock)
    for (let i = 0; i < 40; i++) globalThis.__mic(frame(3))
    await tick(80)
    assert(sock.realtime("audio").length === 0, "idle mic audio was sent: " + sock.realtime("audio").length)
    note("40 idle frames -> 0 sent (silence is not billed)")
    await hold(s, 20, 300)
    assert(s.store.talking() === true, "talking")
    const startAt = sock.realtime("activityStart")[0]?.__at
    assert(startAt, "no activityStart")
    s.store.pttRelease()
    const releasedAt = Date.now()
    for (let i = 0; i < 5; i++) globalThis.__mic(frame(4))
    await waitFor(() => sock.realtime("activityEnd").length === 1, 2000, "activityEnd")
    const endAt = sock.realtime("activityEnd")[0].__at
    const kinds = sock.kinds().filter((k) => k === "activityStart" || k === "audio" || k === "activityEnd")
    const audio = sock.realtime("audio").length
    note(`sent: activityStart, ${audio} audio frames (13 pre-roll + 20 held + ${audio - 33} tail), activityEnd ${endAt - releasedAt} ms after release`)
    assert(kinds[0] === "activityStart" && kinds[kinds.length - 1] === "activityEnd", kinds.join(","))
    assert(audio === 13 + 20 + 5, "audio frames " + audio)
    assert(endAt - releasedAt >= 180, "tail too short: " + (endAt - releasedAt))
    assert(endAt - releasedAt < 450, "tail too long (old 500 ms?): " + (endAt - releasedAt))
    assert(sock.realtime("audioStreamEnd").length === 0, "audioStreamEnd sent")
    sock.reply("Sure, the README says hello.", { userWords: ["What does the", " README say?"] })
    await waitFor(() => (globalThis.__played || []).length >= 2, 2000, "audio played")
    await waitFor(() => JSON.stringify(s.store.captions()).includes("README says hello"), 4000, "caption")
    note("captions: " + JSON.stringify(s.store.captions().map((l) => l.role[0] + ": " + l.text)))
    await end(s, fake, p)
  })

  await check("B2 PTT: a tap shorter than 200 ms sends nothing and asks nothing", async (note) => {
    const fake = new FakeGemini().install()
    const s = await scenario({ settings: PTT })
    const p = s.store.start("s1")
    const sock = await live(s, fake)
    await settled(s, sock)
    s.store.pttPress()
    globalThis.__mic(frame(9))
    await tick(60)
    s.store.pttRelease()
    await tick(700)
    note(`activityStart=${sock.realtime("activityStart").length} activityEnd=${sock.realtime("activityEnd").length} audio=${sock.realtime("audio").length}`)
    assert(sock.realtime("activityStart").length === 0 && sock.realtime("audio").length === 0, "tap sent something")
    await end(s, fake, p)
  })

  await check("B3 BARGE-IN: pressing while Gemini speaks cuts the audio at once, drops the rest of that reply, activityStart interrupts it server-side, the new turn is answered", async (note) => {
    const fake = new FakeGemini().install()
    const s = await scenario({ settings: PTT })
    const p = s.store.start("s1")
    const sock = await live(s, fake)
    await settled(s, sock)
    sock.reply("This is a long answer that keeps going and going.", { complete: false })
    await waitFor(() => s.store.activity() === "speaking", 2000, "speaking")
    const playedBefore = globalThis.__played.length
    const flushedBefore = globalThis.__flushed
    s.store.pttPress()
    assert(globalThis.__flushed > flushedBefore, "player not flushed on press")
    sock.emit({ serverContent: { modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(4800, 7).toString("base64") } }] } } })
    sock.emit({ serverContent: { outputTranscription: { text: " still the old reply" } } })
    for (let i = 0; i < 15; i++) {
      globalThis.__mic(frame(9))
      await tick(20)
    }
    await waitFor(() => sock.realtime("activityStart").length === 1, 1000, "activityStart")
    await tick(30)
    const lateOldPlayed = globalThis.__played.length - playedBefore
    note(`player flushed on press; late chunks of the old reply played: ${lateOldPlayed}; server interrupted the reply on activityStart`)
    assert(lateOldPlayed === 0, "old reply audio played after the press")
    s.store.pttRelease()
    await waitFor(() => sock.realtime("activityEnd").length === 1, 2000, "activityEnd")
    sock.reply("Okay, stopping there.")
    await waitFor(() => JSON.stringify(s.store.captions()).includes("stopping there"), 4000, "new reply")
    assert(!JSON.stringify(s.store.captions()).includes("still the old reply"), "old reply text kept after barge-in")
    await end(s, fake, p)
  })

  await check("B4 TOOL (blocking read_file on push-to-talk): through the real RPC to the file on disk, answered with toolResponse, no audioStreamEnd", async (note) => {
    const fake = new FakeGemini().install()
    const s = await scenario({ settings: PTT })
    const p = s.store.start("s1")
    const sock = await live(s, fake)
    await settled(s, sock)
    sock.toolCall([["t1", "read_file", { path: "README.md" }]])
    await waitFor(() => sock.of("toolResponse").length === 1, 4000, "toolResponse")
    const out = JSON.stringify(sock.of("toolResponse")[0])
    note("toolResponse carries the file: " + /Hello from the gemini e2e README/.test(out) + "; audioStreamEnd sent: " + sock.realtime("audioStreamEnd").length)
    assert(/Hello from the gemini e2e README/.test(out), out.slice(0, 200))
    assert(sock.realtime("audioStreamEnd").length === 0, "audioStreamEnd on push-to-talk")
    await end(s, fake, p)
  })

  await check("C1 RESULTS: two spawn_task jobs finish together while Gemini is speaking -> held, then ONE [App result] turn carrying both, after the reply ends", async (note) => {
    globalThis.__sessions = new Map()
    globalThis.__done = {}
    const fake = new FakeGemini().install()
    const s = await scenario({ settings: PTT })
    const p = s.store.start("s1")
    const sock = await live(s, fake)
    await settled(s, sock)
    sock.toolCall([["j1", "spawn_task", { text: "Fix the broken test file" }], ["j2", "spawn_task", { text: "Render the next video" }]])
    await waitFor(() => sock.of("toolResponse").length === 2, 4000, "two started")
    sock.reply("Both jobs are running now and I am still talking.", { complete: false })
    globalThis.__done = { "child-1": "Test file fixed; 14 tests pass.", "child-2": "E6 rendered, no white flash." }
    await tick(6500)
    const whileSpeaking = results(sock).length
    note("results sent while Gemini was still speaking: " + whileSpeaking)
    assert(whileSpeaking === 0, "a result talked over the reply")
    sock.complete()
    await waitFor(() => results(sock).length >= 1, 3000, "result turn")
    await tick(300)
    const r = results(sock)
    note("[App result] turns: " + r.length + "; first: " + JSON.stringify(r[0].slice(0, 160)))
    assert(r.length === 1, "result turns " + r.length)
    assert(/14 tests pass/.test(r[0]) && /E6 rendered/.test(r[0]) && /2 background results/.test(r[0]), r[0])
    await waitFor(() => JSON.stringify(s.store.captions()).includes("14 tests pass"), 4000, "result spoken")
    await end(s, fake, p)
  })

  await check("C2 RESULTS + IDLE: a parked (idle hung-up) call redials for a finished job: resumes with the handle, no prompt resent, no recap, and tells the result", async (note) => {
    globalThis.__sessions = new Map()
    globalThis.__done = {}
    const fake = new FakeGemini().install()
    const s = await scenario({ settings: { ...PTT, geminiIdleMinutes: 0.01 } })
    const p = s.store.start("s1")
    const sock = await live(s, fake)
    await settled(s, sock)
    sock.toolCall([["j1", "spawn_task", { text: "Long render job" }]])
    await waitFor(() => sock.of("toolResponse").length === 1, 4000, "started")
    sock.reply("Started the render.")
    await waitFor(() => s.store.idleParked() === true, 8000, "parked")
    note("parked: socket 0 closed by client " + JSON.stringify(sock.closedByClient) + "; phase " + s.store.phase())
    assert(sock.closedByClient && sock.closedByClient.reason === "idle", "not closed as idle")
    assert(s.store.phase() === "live", "phase " + s.store.phase())
    globalThis.__done = { "child-1": "Render finished: final.mp4 is 61 seconds." }
    await waitFor(() => fake.sockets.length === 2, 8000, "redial")
    const s1 = fake.sockets[1]
    await waitFor(() => results(s1).length === 1, 4000, "result on the new socket")
    const setup = s1.of("setup")[0].setup
    note("redial setup: handle=" + JSON.stringify(setup.sessionResumption) + "; systemInstruction resent=" + ("systemInstruction" in setup) + "; recap turns=" + s1.clientTexts().filter((t) => /connection dropped/.test(t)).length)
    assert(setup.sessionResumption.handle === "handle-1", "handle " + JSON.stringify(setup.sessionResumption))
    assert(!("systemInstruction" in setup), "system prompt resent")
    assert(!s1.clientTexts().some((t) => /connection dropped/.test(t)), "recap sent after an idle wake")
    assert(/61 seconds/.test(results(s1)[0]), results(s1)[0])
    assert(s.store.idleParked() === false, "still parked")
    await end(s, fake, p)
  })

  await check("C3 RESULTS: ask_opencode that outlasts its wait is watched to the end and told (as on Grok)", async (note) => {
    globalThis.__sessions = new Map()
    globalThis.__done = {}
    globalThis.__ask = "timeout"
    const fake = new FakeGemini().install()
    const s = await scenario({ settings: PTT })
    const p = s.store.start("s1")
    const sock = await live(s, fake)
    await settled(s, sock)
    sock.toolCall([["a1", "ask_opencode", { text: "Study the whole project first" }]])
    await waitFor(() => sock.of("toolResponse").length === 1, 6000, "still-working output")
    const out = JSON.stringify(sock.of("toolResponse")[0])
    assert(/told the result as soon as it finishes/.test(out), out.slice(0, 300))
    sock.reply("Still working on it, I will tell you.")
    globalThis.__done = { s1: "Study done: branch quality-task-1, both fixes are in." }
    await waitFor(() => results(sock).some((t) => /finished your earlier request[\s\S]*quality-task-1/.test(t)), 9000, "result told")
    note("told: " + JSON.stringify(results(sock)[0].split("\n\n")[1]))
    globalThis.__ask = "answer"
    await end(s, fake, p)
  })

  await check("D1 CARRY-OVER: a job still running when a Gemini call ends is watched by the next Gemini call and told; the leftover never lands in Grok's carry", async (note) => {
    globalThis.__sessions = new Map()
    globalThis.__done = {}
    const fake = new FakeGemini().install()
    const first = await scenario({ settings: PTT })
    const p = first.store.start("s1")
    const sock = await live(first, fake)
    await settled(first, sock)
    sock.toolCall([["j1", "spawn_task", { text: "Long render job" }]])
    await waitFor(() => sock.of("toolResponse").length === 1, 4000, "started")
    await end(first, fake, p)
    const keys = [...globalThis.localStorage.__mem.keys()].filter((k) => /carry/.test(k))
    note("after call 1, carry keys: " + JSON.stringify(keys))
    assert(keys.includes("phonic-voice:gemini-carry:s1") && !keys.includes("phonic-voice:grok-carry:s1"), "carry key")
    globalThis.__done = { "child-1": "Render finished: final.mp4 is 61 seconds." }
    // Over 30 s later, so call 2 is a fresh session, not a resume.
    const KEYJ = "phonic-voice.journal.v1"
    const aged = JSON.parse(globalThis.localStorage.getItem(KEYJ) || "[]").map((c) => ({ ...c, startedAt: c.startedAt - 120_000, endedAt: (c.endedAt ?? c.startedAt) - 120_000 }))
    globalThis.localStorage.setItem(KEYJ, JSON.stringify(aged))
    const fake2 = new FakeGemini().install()
    const second = await scenario({ settings: PTT, keepStorage: true })
    const p2 = second.store.start("s1")
    const sock2 = await live(second, fake2)
    await waitFor(() => results(sock2).some((t) => /Long render job[\s\S]*61 seconds/.test(t)), 9000, "carried job told")
    note("call 2 told: " + JSON.stringify(results(sock2)[0].split("\n\n")[1]))
    await end(second, fake2, p2)
  })

  await check("D2 GREETING + MEMORY: the next call opens with where the last one stopped; the saved fact is 'you last asked', not 'you opened with'", async (note) => {
    globalThis.__sessions = new Map()
    globalThis.__done = {}
    const fake = new FakeGemini().install()
    const first = await scenario({ settings: PTT })
    const p = first.store.start("s1")
    const sock = await live(first, fake)
    await settled(first, sock)
    await hold(first, 15)
    first.store.pttRelease()
    await waitFor(() => sock.realtime("activityEnd").length === 1, 2000, "activityEnd")
    sock.reply("E5 rendered cleanly and the white flash is gone now. Want me to commit?", { userWords: ["Render E5 again and", " check for the white flash."] })
    await waitFor(() => JSON.stringify(first.store.captions()).includes("white flash is gone"), 5000, "reply captioned")
    await tick(300)
    await end(first, fake, p)
    const memory = globalThis.localStorage.getItem("phonic-voice.memory.v1") || ""
    note("memory fact: " + JSON.stringify((memory.match(/On [0-9-]+ \(voice call[^"]*/) || [""])[0].slice(0, 200)))
    assert(/you last asked: Render E5 again and check for the white flash\./.test(memory), "end summary missing")
    assert(!/you opened with/.test(memory), "old opening-line fact saved")
    const KEYJ = "phonic-voice.journal.v1"
    const aged = JSON.parse(globalThis.localStorage.getItem(KEYJ) || "[]").map((c) => ({ ...c, startedAt: c.startedAt - 2_400_000, endedAt: (c.endedAt ?? c.startedAt) - 2_400_000, turns: c.turns.map((t) => ({ ...t, at: t.at - 2_400_000 })) }))
    globalThis.localStorage.setItem(KEYJ, JSON.stringify(aged))
    const fake2 = new FakeGemini().install()
    const second = await scenario({ settings: PTT, keepStorage: true })
    const p2 = second.store.start("s1")
    const sock2 = await live(second, fake2)
    await waitFor(() => sock2.clientTexts().some((t) => t.startsWith("[App narration")), 3000, "greeting")
    const said = (sock2.clientTexts().find((t) => t.startsWith("[App narration")).match(/"([\s\S]*)"$/) || [])[1] || ""
    note("call 2 greeting: " + JSON.stringify(said))
    assert(/^Back\./.test(said) && /white flash is gone/.test(said), said)
    await end(second, fake2, p2)
  })

  await check("E1 TRANSCRIPT: the caller's words arrive after the reply started, in pieces -> ONE user line, placed BEFORE the reply, in the captions and the saved call", async (note) => {
    const fake = new FakeGemini().install()
    const s = await scenario({ settings: PTT })
    const p = s.store.start("s1")
    const sock = await live(s, fake)
    await settled(s, sock)
    await hold(s, 15)
    s.store.pttRelease()
    await waitFor(() => sock.realtime("activityEnd").length === 1, 2000, "activityEnd")
    sock.reply("Yes, I can look at a few frames of it.", { complete: false, userWords: ["Are you able to watch"] })
    await tick(200)
    for (const w of [" the video,", " um, somehow", " we created in the past?"]) sock.emit({ serverContent: { inputTranscription: { text: w } } })
    sock.complete()
    await waitFor(() => JSON.stringify(s.store.captions()).includes("a few frames of it."), 5000, "reply")
    await tick(300)
    const all = s.store.captions()
    note("captions: " + JSON.stringify(all.map((l) => l.role[0] + ": " + l.text)))
    const users = all.filter((l) => /Are you able to watch/.test(l.text))
    assert(users.length === 1, "user lines " + users.length)
    assert(/somehow we created in the past\?$/.test(users[0].text), users[0].text)
    assert(all.indexOf(users[0]) < all.findIndex((l) => /a few frames/.test(l.text)), "user line after the reply")
    await end(s, fake, p)
    const calls = JSON.parse(globalThis.localStorage.getItem("phonic-voice.journal.v1") || "[]")
    const turns = calls[calls.length - 1].turns.map((t) => t.role[0] + ": " + t.text)
    note("saved call: " + JSON.stringify(turns))
    const u = turns.findIndex((t) => /^u: Are you able to watch the video, um, somehow we created in the past\?$/.test(t))
    const a = turns.findIndex((t) => /a few frames/.test(t))
    assert(u >= 0 && a > u && turns.filter((t) => /Are you able/.test(t)).length === 1, "saved order/duplicates")
  })

  await check("E2 PACING: a 2 s reply's words appear as its audio plays (not all at once), then settle", async (note) => {
    const fake = new FakeGemini().install()
    const s = await scenario({ settings: PTT })
    const p = s.store.start("s1")
    const sock = await live(s, fake)
    await settled(s, sock)
    await tick(800) // the greeting's own audio has finished playing
    const text = "One two three four five six seven eight nine ten eleven twelve."
    sock.reply(text, { chunks: 4, chunkBytes: 24000 }) // 4 x 500 ms
    const seen = []
    const t0 = Date.now()
    for (let i = 0; i < 14; i++) {
      await tick(100)
      seen.push((Date.now() - t0) + "ms " + JSON.stringify(s.store.captions().filter((l) => /^One/.test(l.text)).map((l) => l.text.slice(0, 40) + (l.final ? "|F" : "|p"))))
    }
    note("timeline: " + seen.join(" ; "))
    const line = s.store.captions().find((l) => l.role === "assistant" && /^One/.test(l.text))
    const early = line ? line.text : ""
    assert(line && early.length > 0, "nothing of the reply shown after 1.4 s")
    assert(/^\d+ms \[\]/.test(seen[0]) && !/^\d+ms \[\]/.test(seen[5]), "first words not shown within ~600 ms of the audio: " + seen.slice(0, 6).join(" ; "))
    await waitFor(() => s.store.captions().some((l) => l.role === "assistant" && l.text === text && l.final), 5000, "settled")
    note("shown 1.4 s in: " + JSON.stringify(early) + "; settled in full after the audio")
    assert(early.length < text.length, "all words shown at once")
    await end(s, fake, p)
  })

  await check("F1 IDLE + RESUME by press: idle hang-up, then a press redials with the handle and the whole turn (activityStart, every frame, activityEnd) goes to the new socket; tokens add up across both sessions", async (note) => {
    const fake = new FakeGemini().install()
    const s = await scenario({ settings: { ...PTT, geminiIdleMinutes: 0.01 } })
    const p = s.store.start("s1")
    const sock = await live(s, fake)
    await settled(s, sock)
    sock.usage(1000, 2000, 8000, 0)
    await waitFor(() => s.store.idleParked() === true, 8000, "parked")
    const costParked = s.store.cost()
    await hold(s, 20, 400)
    await waitFor(() => fake.sockets.length === 2 && fake.sockets[1].of("setup").length === 1, 3000, "redial")
    s.store.pttRelease()
    const s1 = fake.sockets[1]
    await waitFor(() => s1.realtime("activityEnd").length === 1, 3000, "activityEnd on the new socket")
    const k = s1.kinds().filter((x) => x === "activityStart" || x === "audio" || x === "activityEnd")
    note(`new socket: handle=${JSON.stringify(s1.of("setup")[0].setup.sessionResumption)}; ${k[0]}, ${k.filter((x) => x === "audio").length} audio, ${k[k.length - 1]}`)
    assert(k[0] === "activityStart" && k[k.length - 1] === "activityEnd", k.join(","))
    assert(k.filter((x) => x === "audio").length >= 20, "frames lost on redial")
    assert(s1.of("setup")[0].setup.sessionResumption.handle === "handle-1", "no handle")
    s1.usage(500, 100, 9000, 0)
    await tick(30)
    const costAfter = s.store.cost()
    note(`measured cost after session 1: $${costParked.toFixed(5)}; after session 2: $${costAfter.toFixed(5)} (sessions add up)`)
    const want = (1500 * 3 + 2100 * 12 + 17000 * 0.75) / 1e6
    assert(Math.abs(costAfter - want) < 1e-6, `cost ${costAfter} want ${want}`)
    await end(s, fake, p)
  })

  await check("F2 DROP mid-hold: an unplanned 1011 while the caller holds -> rejoin, the turn is replayed onto the new socket (recap kept for drops)", async (note) => {
    const fake = new FakeGemini().install()
    const s = await scenario({ settings: PTT })
    const p = s.store.start("s1")
    const sock = await live(s, fake)
    await settled(s, sock)
    await hold(s, 15, 300)
    sock.serverClose(1011, "The service is currently unavailable.")
    for (let i = 0; i < 5; i++) {
      globalThis.__mic(frame(8))
      await tick(20)
    }
    await waitFor(() => fake.sockets.length === 2 && fake.sockets[1].of("setup").length === 1 && s.store.phase() === "live", 4000, "rejoined")
    s.store.pttRelease()
    const s1 = fake.sockets[1]
    await waitFor(() => s1.realtime("activityEnd").length === 1, 3000, "activityEnd")
    const audio = s1.realtime("audio").length
    note(`rejoined; new socket got activityStart + ${audio} frames + activityEnd`)
    assert(audio >= 15 + 5, "frames " + audio)
    await end(s, fake, p)
  })

  await check("I1 PTT WINDOWS TIMING: a mic pacer that ticks slower than the mic (30 ms vs 20 ms, as Windows timers can) must not hold back audio: every frame captured while held, and every tail frame captured before activityEnd, reach Gemini before it", async (note) => {
    const fake = new FakeGemini().install()
    const s = await scenario({ settings: PTT })
    const p = s.store.start("s1")
    const sock = await live(s, fake)
    await settled(s, sock)
    // Frames carry a number in their first four bytes, so the socket shows exactly which ones arrived.
    const numbered = (n) => {
      const b = Buffer.alloc(640, 7)
      b.writeUInt32LE(n, 0)
      return b.toString("base64")
    }
    const idsSent = () => sock.realtime("audio").map((m) => Buffer.from(m.realtimeInput.audio.data, "base64").readUInt32LE(0))
    // Slow the 20 ms mic pacer to 30 ms (a slow Windows timer), only while this check runs.
    const realSetInterval = globalThis.setInterval
    globalThis.setInterval = (fn, ms, ...rest) => realSetInterval(fn, ms === 20 ? 30 : ms, ...rest)
    // When each tail frame was captured. The test's own 20 ms waits can run slow on Windows, so
    // how many tail frames fit before activityEnd varies; what must hold is that each one that
    // was captured before activityEnd was also sent before it.
    const fedAt = new Map()
    try {
      for (let i = 0; i < 20; i++) {
        globalThis.__mic(numbered(1 + i)) // idle: kept locally as pre-roll
        await tick(20)
      }
      s.store.pttPress()
      for (let i = 0; i < 25; i++) {
        globalThis.__mic(numbered(100 + i)) // held, real-time cadence
        await tick(20)
      }
      s.store.pttRelease()
      for (let i = 0; i < 15; i++) {
        fedAt.set(500 + i, Date.now())
        globalThis.__mic(numbered(500 + i)) // tail, real-time cadence
        await tick(20)
      }
      await waitFor(() => sock.realtime("activityEnd").length === 1, 2000, "activityEnd")
      await tick(150)
    } finally {
      globalThis.setInterval = realSetInterval
    }
    const ids = idsSent()
    const endAt = sock.realtime("activityEnd")[0].__at
    const sentBeforeEnd = new Set(sock.realtime("audio").filter((m) => m.__at <= endAt).map((m) => Buffer.from(m.realtimeInput.audio.data, "base64").readUInt32LE(0)))
    const heldMissing = Array.from({ length: 25 }, (_, i) => 100 + i).filter((n) => !sentBeforeEnd.has(n))
    const tailCaptured = Array.from(fedAt).filter(([, at]) => at < endAt).map(([n]) => n)
    const tailMissing = tailCaptured.filter((n) => !sentBeforeEnd.has(n))
    note(`held frames missing before activityEnd: ${heldMissing.length} of 25 (${heldMissing.slice(0, 6).join(",")}); tail frames captured before activityEnd: ${tailCaptured.length}, of which missing before it: ${tailMissing.length} (${tailMissing.slice(0, 6).join(",")}); total sent ${ids.length}`)
    assert(heldMissing.length === 0, "held audio never sent: " + heldMissing.join(","))
    assert(tailCaptured.length >= 4, "test did not feed enough tail frames before activityEnd: " + tailCaptured.length)
    assert(tailMissing.length === 0, "tail audio dropped: " + tailMissing.length + " of " + tailCaptured.length + " tail frames captured before activityEnd were not sent before it")
    assert(sock.realtime("activityStart").length === 1 && sock.realtime("activityEnd").length === 1, "turn framing")
    await end(s, fake, p)
  })

  await check("J1 PTT DIRECT SEND: frames reach Gemini in capture order even when fed in a burst; the pre-roll sent on press is the 13 NEWEST idle frames; frames fed after the socket closed the turn never leak into the next one", async (note) => {
    const fake = new FakeGemini().install()
    const s = await scenario({ settings: PTT })
    const p = s.store.start("s1")
    const sock = await live(s, fake)
    await settled(s, sock)
    const numbered = (n) => {
      const b = Buffer.alloc(640, 7)
      b.writeUInt32LE(n, 0)
      return b.toString("base64")
    }
    const idsSent = () => sock.realtime("audio").map((m) => Buffer.from(m.realtimeInput.audio.data, "base64").readUInt32LE(0))
    for (let i = 0; i < 30; i++) globalThis.__mic(numbered(1 + i)) // idle burst, no waiting: ids 1..30
    await tick(40)
    assert(idsSent().length === 0, "idle audio must stay local before a press")
    s.store.pttPress()
    for (let i = 0; i < 40; i++) globalThis.__mic(numbered(100 + i)) // held burst: ids 100..139
    await tick(300)
    s.store.pttRelease()
    for (let i = 0; i < 5; i++) globalThis.__mic(numbered(500 + i)) // tail burst
    await waitFor(() => sock.realtime("activityEnd").length === 1, 2000, "activityEnd")
    for (let i = 0; i < 5; i++) globalThis.__mic(numbered(900 + i)) // after the turn closed: next turn's pre-roll only
    await tick(150)
    const ids = idsSent()
    const want = [...Array.from({ length: 13 }, (_, i) => 18 + i), ...Array.from({ length: 40 }, (_, i) => 100 + i), ...Array.from({ length: 5 }, (_, i) => 500 + i)]
    note(`sent ${ids.length} frames; pre-roll ${ids.slice(0, 13).join(",")}; order ok=${JSON.stringify(ids) === JSON.stringify(want)}; leaked after close: ${ids.filter((n) => n >= 900).length}`)
    assert(JSON.stringify(ids) === JSON.stringify(want), "frames out of order, missing or extra: " + ids.join(","))
    await end(s, fake, p)
  })

  await check("J2 PTT MUTED: a muted mic sends nothing in push-to-talk, and the muted frames are not in the pre-roll or the turn after unmute", async (note) => {
    const fake = new FakeGemini().install()
    const s = await scenario({ settings: PTT })
    const p = s.store.start("s1")
    const sock = await live(s, fake)
    await settled(s, sock)
    const numbered = (n) => {
      const b = Buffer.alloc(640, 7)
      b.writeUInt32LE(n, 0)
      return b.toString("base64")
    }
    const idsSent = () => sock.realtime("audio").map((m) => Buffer.from(m.realtimeInput.audio.data, "base64").readUInt32LE(0))
    s.store.mute(true)
    s.store.pttPress()
    for (let i = 0; i < 15; i++) {
      globalThis.__mic(numbered(700 + i))
      await tick(15)
    }
    s.store.pttRelease()
    await tick(400)
    const whileMuted = { starts: sock.realtime("activityStart").length, audio: idsSent().length }
    s.store.mute(false)
    for (let i = 0; i < 15; i++) {
      globalThis.__mic(numbered(1 + i)) // idle after unmute
      await tick(15)
    }
    s.store.pttPress()
    for (let i = 0; i < 20; i++) {
      globalThis.__mic(numbered(100 + i))
      await tick(15)
    }
    s.store.pttRelease()
    await waitFor(() => sock.realtime("activityEnd").length === 1, 2000, "activityEnd")
    const ids = idsSent()
    note(`while muted: activityStart=${whileMuted.starts}, audio=${whileMuted.audio}; after unmute sent ${ids.length} frames, muted ids leaked: ${ids.filter((n) => n >= 700).length}`)
    assert(whileMuted.starts === 0 && whileMuted.audio === 0, "a muted mic sent a turn or audio")
    assert(ids.filter((n) => n >= 700).length === 0, "muted frames leaked into the next turn")
    assert(ids.filter((n) => n >= 100 && n < 700).length === 20, "the unmuted turn lost frames")
    await end(s, fake, p)
  })

  await check("H1 NO audioStreamEnd (push-to-talk): through a hold, release and reply, a blocking tool result, and the quiet-mic backstop (loud then 2.5 s silent), on every socket", async (note) => {
    const fake = new FakeGemini().install()
    const s = await scenario()
    const p = s.store.start("s1")
    const sock = await live(s, fake)
    await settled(s, sock)
    await hold(s, 20, 300)
    s.store.pttRelease()
    await waitFor(() => sock.realtime("activityEnd").length === 1, 2000, "activityEnd")
    sock.reply("Hello there.")
    await waitFor(() => s.store.activity() === "quiet", 3000, "quiet after reply")
    sock.toolCall([["t1", "read_file", { path: "README.md" }]])
    await waitFor(() => sock.of("toolResponse").length === 1, 4000, "toolResponse")
    sock.reply("The README says hello.")
    await waitFor(() => s.store.activity() === "quiet", 3000, "quiet after tool reply")
    await quietMicBackstop()
    const ends = streamEnds(fake)
    note(`activityEnd=${sock.realtime("activityEnd").length}; audioStreamEnd on all sockets=${ends}`)
    assert(ends === 0, "audioStreamEnd sent on push-to-talk: " + ends)
    await end(s, fake, p)
  })

  await check("H2 CONTROL (hands-free, saved 'patient'): the same quiet-mic backstop does send audioStreamEnd, so H1 can catch a lost guard", async (note) => {
    const fake = new FakeGemini().install()
    const s = await scenario({ settings: { geminiTurnTaking: "patient" } })
    const p = s.store.start("s1")
    const sock = await live(s, fake)
    await settled(s, sock)
    await quietMicBackstop()
    const ends = streamEnds(fake)
    note("audioStreamEnd on all sockets=" + ends)
    assert(ends >= 1, "hands-free backstop did not send audioStreamEnd: the H1 path is not exercised")
    await end(s, fake, p)
  })

  await check("G1 no Google API key in any console line, socket URL or frame", async (note) => {
    note("console lines captured: " + captured.length)
    assert(!captured.some((l) => l.includes(KEY)), "key in console")
  })

  restore()
  if (process.env.E2E_DEBUG) for (const l of captured) console.log("  [console] " + l.slice(0, 300))
  let failed = 0
  for (const e of evidence) {
    console.log((e.ok ? "ok   " : "FAIL ") + e.label)
    for (const line of e.ev) console.log("       - " + line)
    if (!e.ok) {
      failed++
      console.log("       ! " + e.error)
    }
  }
  console.log(`\n${evidence.length - failed}/${evidence.length} passed, ${failed} failed  [gemini e2e]`)
  fs.rmSync(tmp, { recursive: true, force: true })
  process.exit(failed ? 1 : 0)
})().catch((e) => {
  restore()
  console.error(e)
  process.exit(2)
})
