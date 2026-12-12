/**
 * Headless check of the BUILT window bundle (dist/gui-experimental.cjs), the file
 * OpenCode Desktop actually loads. Catches runtime crashes that tsc and the
 * source-level tests cannot see (for example a createMemo that reads a signal
 * declared after it).
 *
 * jsdom stands in for the window; Solid runs its client build. The plugin's
 * host API (@opencode/plugin/gui) is a thin stub that records contributions and
 * renders ui.* as plain elements. The server half is the real src/index.ts.
 * The Gemini engine inside the bundle talks to tests/lib/fake-gemini.cjs. The
 * microphone is a fake AudioWorklet that the test feeds frames through.
 *
 *   JSDOM_DIR=<folder with node_modules/jsdom> node tests/check-bundle-headless.cjs
 */
const fs = require("fs")
const os = require("os")
const path = require("path")
const Module = require("module")
const { pathToFileURL } = require("url")

const ROOT = path.resolve(path.join(__dirname, ".."))
const NM = path.join(ROOT, "node_modules")
const JSDOM_DIR = process.env.JSDOM_DIR || path.join(ROOT, "..", "headless")
let JSDOM
try {
  ;({ JSDOM } = require(path.join(JSDOM_DIR, "node_modules", "jsdom")))
} catch {
  console.log("skip headless bundle check: jsdom not found under " + JSDOM_DIR + " (box-only check)")
  process.exit(0)
}
const { FakeGemini, waitFor } = require("./lib/fake-gemini.cjs")
const BUNDLE = path.join(ROOT, "dist", "gui-experimental.cjs")
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))
let failures = 0
const ok = (m) => console.log("ok   " + m)
const bad = (m) => {
  failures += 1
  console.log("FAIL " + m)
}

// ---------- window ----------
const dom = new JSDOM("<!doctype html><html><body><div id=root></div></body></html>", { url: "http://localhost/", pretendToBeVisual: true })
const w = dom.window
const pageErrors = []
w.addEventListener("error", (e) => pageErrors.push(String(e.error && e.error.stack || e.message)))
for (const k of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "KeyboardEvent", "PointerEvent", "MouseEvent", "CustomEvent", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "DOMParser", "Text", "DocumentFragment", "SVGElement", "localStorage"]) {
  try {
    if (w[k] !== undefined) Object.defineProperty(globalThis, k, { value: w[k], configurable: true, writable: true })
  } catch {}
}
if (!globalThis.PointerEvent) globalThis.PointerEvent = w.MouseEvent

// ---------- audio fakes ----------
const mics = []
class FakeNode {
  constructor() {
    // AudioParam: any scheduling method is a no-op; value is kept.
    this.gain = new Proxy({ value: 1 }, { get: (t, k) => (k in t ? t[k] : () => {}), set: (t, k, v) => ((t[k] = v), true) })
  }
  connect() {}
  disconnect() {}
}
class FakeAudioContext {
  constructor(opts = {}) {
    this.sampleRate = opts.sampleRate || 48000
    this.state = "running"
    this.destination = new FakeNode()
    this.audioWorklet = { addModule: async () => {} }
    this.t0 = Date.now()
  }
  get currentTime() {
    return (Date.now() - this.t0) / 1000
  }
  addEventListener() {}
  removeEventListener() {}
  resume() {
    return Promise.resolve()
  }
  suspend() {
    return Promise.resolve()
  }
  close() {
    return Promise.resolve()
  }
  createGain() {
    return new FakeNode()
  }
  createMediaStreamSource() {
    return new FakeNode()
  }
  createAnalyser() {
    const n = new FakeNode()
    n.fftSize = 512
    n.getFloatTimeDomainData = (a) => a.fill(0)
    n.getByteTimeDomainData = (a) => a.fill(128)
    return n
  }
  createBuffer(channels, length, rate) {
    const data = new Float32Array(length)
    return { duration: length / rate, length, sampleRate: rate, numberOfChannels: 1, getChannelData: () => data, copyToChannel() {} }
  }
  createBufferSource() {
    const n = new FakeNode()
    n.start = () => {
      globalThis.__playedBuffers = (globalThis.__playedBuffers || 0) + 1
    }
    n.stop = () => {}
    n.addEventListener = () => {}
    return n
  }
}
class FakeWorkletNode extends FakeNode {
  constructor(ctx) {
    super()
    this.ctx = ctx
    this.port = { onmessage: null, postMessage() {}, close() {} }
    mics.push(this)
  }
}
globalThis.AudioContext = FakeAudioContext
globalThis.AudioWorkletNode = FakeWorkletNode
w.AudioContext = FakeAudioContext
Object.defineProperty(w.navigator, "mediaDevices", {
  value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }), enumerateDevices: async () => [] },
  configurable: true,
})
globalThis.URL.createObjectURL = () => "blob:fake"
globalThis.URL.revokeObjectURL = () => {}
function micFrame() {
  const node = mics[mics.length - 1]
  if (!node || !node.port.onmessage) return false
  const pcm = new Float32Array(320).fill(0.2)
  node.port.onmessage({ data: { type: "frame", pcm, time: node.ctx.currentTime } })
  return true
}

// ---------- host stub for @opencode/plugin/gui ----------
const contributions = []
let pluginCtx
const solid = require(path.join(NM, "solid-js/dist/solid.cjs"))
// web and store must see the same (client) Solid, so the hook is in place before they load.
const preLoad = Module._load
Module._load = function (request) {
  if (request === "solid-js") return solid
  return preLoad.apply(this, arguments)
}
const web = require(path.join(NM, "solid-js/web/dist/web.cjs"))
const store = require(path.join(NM, "solid-js/store/dist/store.cjs"))
function el(tag, props, extra) {
  const node = document.createElement(tag)
  if (props.id) node.id = props.id
  if (props.title) node.setAttribute("data-title", typeof props.title === "string" ? props.title : "")
  if (extra) extra(node)
  if ("children" in props) web.insert(node, () => props.children)
  return node
}
const ui = {
  Button: (p) => el("button", p, (n) => n.addEventListener("click", () => p.onClick && p.onClick())),
  Select: (p) =>
    el("select", { id: p.id }, (n) => {
      n.setAttribute("aria-label", p.label || "")
      for (const o of p.options || []) {
        const opt = document.createElement("option")
        opt.value = o.value
        opt.textContent = o.label
        n.appendChild(opt)
      }
      solid.createRenderEffect(() => (n.value = p.value ?? ""))
      n.addEventListener("change", () => p.onChange && p.onChange(n.value))
    }),
  Switch: (p) => el("input", {}, (n) => {
    n.type = "checkbox"
    solid.createRenderEffect(() => (n.checked = !!p.checked))
    n.addEventListener("change", () => p.onChange && p.onChange(n.checked))
  }),
  TextInput: (p) => el("input", {}, (n) => {
    solid.createRenderEffect(() => (n.value = p.value ?? ""))
    n.addEventListener("input", () => p.onInput && p.onInput(n.value))
  }),
  SettingsLayout: (p) => el("div", p),
  SettingsSection: (p) => el("section", p),
  SettingsRow: (p) => el("div", p, (n) => {
    n.setAttribute("data-row", p.id || "")
    const t = document.createElement("span")
    t.textContent = typeof p.title === "string" ? p.title : ""
    n.appendChild(t)
  }),
}
const guiStub = {
  Plugin: { define: (x) => x },
  Command: "Command",
  ComposerPill: "ComposerPill",
  Panel: "Panel",
  SettingsPage: "SettingsPage",
  Slot: "Slot",
  usePlugin: () => pluginCtx,
}
const rpcStub = { Rpc: new Proxy({}, { get: (_, k) => (...a) => ({ __rpc: [k, ...a] }) }) }
const realLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === "solid-js") return solid
  if (request === "solid-js/web") return web
  if (request === "solid-js/store") return store
  if (request === "@opencode/plugin/gui") return guiStub
  if (request === "@opencode/plugin/rpc") return new Proxy(rpcStub, { get: (t, k) => (k in t ? t[k] : (...a) => ({ __rpc: [k, ...a] })) })
  if (request === "effect") return realLoad.call(this, process.env.EFFECT_DIR || path.join(ROOT, "..", "..", "work", "node_modules", "effect", "dist", "index.js"), parent, isMain)
  return realLoad.apply(this, arguments)
}

;(async () => {
  // ---------- server half: the real src/index.ts ----------
  const { build } = require("esbuild")
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-headless-"))
  const serverOut = path.join(tmp, "server.mjs")
  await build({
    entryPoints: [path.join(ROOT, "src/index.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: serverOut,
    logLevel: "silent",
    nodePaths: [NM],
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  })
  process.env.GEMINI_API_KEY = "AIzaFAKE-headless"
  globalThis.fetch = async (url) => {
    if (!String(url).startsWith("https://generativelanguage.googleapis.com/v1alpha/auth_tokens")) throw new TypeError("blocked " + url)
    return { ok: true, status: 200, json: async () => ({ name: "auth_tokens/headless" }), text: async () => "" }
  }
  const server = (await import(pathToFileURL(serverOut).href)).default
  const handlers = {}
  // The laptop's saved data from before the port: Gemini hands-free "patient", no marker.
  const kv = new Map([["settings", { voice: "grant", speed: 1, language: "en", maxMinutes: 0, engine: "grok", grokTurnMode: "ptt", geminiTurnTaking: "patient" }]])
  await server.setup({
    storage: { get: async (k) => kv.get(k), set: async (k, v) => void kv.set(k, v), delete: async (k) => void kv.delete(k) },
    location: { directory: tmp },
    session: { get: async () => ({ id: "s1", title: "Headless", location: { directory: tmp } }) },
    rpc: { register: async (_t, h) => Object.assign(handlers, h) },
    log: { info() {}, warn() {}, error() {} },
    on: () => () => {},
    scope: { addFinalizer() {} },
  })
  // Pre-port "patient" must come through the real server as push-to-talk.
  let settings = { ...(await handlers.settings({})), engine: "gemini" }
  const wired = { ...handlers }
  wired.settings = async () => settings
  wired.saveSettings = async (next) => {
    settings = { ...settings, ...next }
    return settings
  }
  wired.agent = async () => ({ agentID: "a", agentName: "voice", voice: "grant", sampleRate: 16000, prompt: "" })
  wired.token = async () => ({ token: "phonic-fake", expiresAt: "" })
  wired.widget = async () => ({})
  wired.widgetCommand = async () => ({})
  wired.geminiFallbackReady = async () => ({ phonicKey: false })
  const client = {
    rpc: () => wired,
    session: { get: async () => ({ id: "s1", title: "Headless", directory: tmp }), context: async () => [], create: async () => ({ id: "c1" }), prompt: async () => ({}) },
  }

  // ---------- load the bundle and run setup ----------
  let plugin
  try {
    plugin = require(BUNDLE)
    plugin = plugin.default || plugin
    ok("bundle loads (" + fs.statSync(BUNDLE).size + " bytes)")
  } catch (e) {
    bad("bundle failed to load: " + (e && e.stack))
    process.exit(1)
  }
  pluginCtx = {
    id: "phonic-voice",
    client,
    t: (k) => k,
    ui,
    sessions: { current: () => ({ id: "s1" }) },
    layout: { open() {} },
    add: (kind, value) => contributions.push({ kind, value }),
  }
  const root = document.getElementById("root")
  let dispose
  try {
    dispose = solid.createRoot((d) => {
      plugin.setup(pluginCtx)
      return d
    })
    ok("setup ran; contributions: " + contributions.map((c) => c.kind + (c.value && c.value.id ? ":" + c.value.id : "")).join(", "))
  } catch (e) {
    bad("setup threw: " + (e && e.stack))
    process.exit(1)
  }
  const mount = (name, fn) => {
    const host = document.createElement("div")
    host.setAttribute("data-mount", name)
    root.appendChild(host)
    try {
      web.render(fn, host)
      ok("rendered " + name)
    } catch (e) {
      bad("render " + name + " threw: " + (e && e.stack))
    }
    return host
  }
  const panel = contributions.find((c) => c.kind === "Panel").value
  const slot = contributions.find((c) => c.kind === "Slot").value
  const page = contributions.find((c) => c.kind === "SettingsPage").value
  const panelHost = mount("Panel (idle)", () => panel.render({ session: { id: "s1" } }))
  mount("Slot (push-to-talk keys)", () => slot.render())
  const pageHost = page.render ? mount("SettingsPage", () => page.render()) : null
  for (const pill of contributions.filter((c) => c.kind === "ComposerPill")) {
    try {
      pill.value.show({ session: { id: "s1" } })
      ok("composer pill " + pill.value.id + " show()")
    } catch (e) {
      bad("pill " + pill.value.id + " threw: " + (e && e.stack))
    }
  }
  await tick(100)
  if (pageHost) {
    const select = [...pageHost.querySelectorAll("select")].find((s) => [...s.options].some((o) => o.value === "ptt"))
    if (!select) bad("settings: no push-to-talk option for Gemini")
    else if (select.value !== "ptt") bad("settings: Gemini turn-taking default is " + select.value + ", not push to talk")
    else if (select.options[0].value !== "ptt") bad("settings: push to talk is not the first option")
    else ok("settings: Gemini turn-taking offers push to talk first; selected by default=" + select.value)
    const idleText = panelHost.textContent
    idleText.includes("Talk to this session with Gemini. Press Call, then hold") && !idleText.includes("goes to Phonic")
      ? ok("idle panel copy is Gemini's push-to-talk text (no Phonic or Grok wording)")
      : bad("idle panel copy for Gemini is wrong: " + idleText.slice(0, 200))
    const text = pageHost.textContent
    !text.includes("$0.08") ? ok("Gemini settings show no Grok pricing") : bad("Grok's $0.08/min pricing shows while the engine is Gemini")
    text.includes("Turn-taking (Gemini): push to talk or hands-free") ? ok("settings: turn-taking row title names push to talk") : bad("settings: turn-taking row title lacks push to talk")
    const idle = [...pageHost.querySelectorAll("select")].find((s) => s.getAttribute("aria-label") === "Hang up when idle (Gemini)" || [...s.options].some((o) => o.textContent === "Never"))
    idle && text.includes("Hang up when idle (Gemini)") ? ok("settings: Gemini idle hang-up row shown (push-to-talk), selected=" + idle.value) : bad("settings: no Gemini idle hang-up row")
  }

  // ---------- a Gemini push-to-talk call through the built bundle ----------
  const fake = new FakeGemini().install()
  w.WebSocket = globalThis.WebSocket
  const cmd = contributions.find((c) => c.kind === "Command").value()
  const started = cmd.run().catch((e) => bad("start threw: " + e))
  try {
    await waitFor(() => fake.sockets[0] && fake.sockets[0].of("setup").length === 1, 5000, "setup")
    await waitFor(() => panelHost.querySelector("button.grok-ptt-button"), 5000, "hold-to-talk button")
    const button = panelHost.querySelector("button.grok-ptt-button")
    ok("panel shows the hold button on a Gemini call: " + JSON.stringify(button.getAttribute("aria-label")))
    if (!/Gemini/.test(button.getAttribute("aria-label") || "")) bad("button does not name Gemini")
    const hint = panelHost.textContent.includes("let go to send")
    hint ? ok("panel shows the push-to-talk hint") : bad("no push-to-talk hint")
    const sock = fake.sockets[0]
    await waitFor(() => sock.clientTexts().some((t) => t.startsWith("[App narration")), 3000, "greeting")
    await tick(400)
    for (let i = 0; i < 10; i++) micFrame()
    await tick(200)
    const idleAudio = sock.realtime("audio").length
    idleAudio === 0 ? ok("no audio sent while not holding") : bad("idle audio sent: " + idleAudio)
    // Space, the default push-to-talk key, held then released.
    w.document.body.dispatchEvent(new w.KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true }))
    w.dispatchEvent(new w.KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true }))
    for (let i = 0; i < 15; i++) {
      micFrame()
      await tick(20)
    }
    w.document.body.dispatchEvent(new w.KeyboardEvent("keyup", { key: " ", code: "Space", bubbles: true }))
    w.dispatchEvent(new w.KeyboardEvent("keyup", { key: " ", code: "Space", bubbles: true }))
    await waitFor(() => sock.realtime("activityEnd").length === 1, 3000, "activityEnd after Space")
    ok(`Space held: activityStart=${sock.realtime("activityStart").length}, audio=${sock.realtime("audio").length}, activityEnd=${sock.realtime("activityEnd").length}`)
    sock.reply("I heard you through the built bundle.", { userWords: ["Testing the", " built bundle."] })
    await waitFor(() => panelHost.textContent.includes("built bundle."), 4000, "captions in the panel")
    ok("panel shows the caller's line and the reply")
  } catch (e) {
    bad("call through the bundle: " + (e && e.message))
    console.log("panel text: " + panelHost.textContent.slice(0, 600))
    console.log("panel html: " + panelHost.innerHTML.slice(0, 1500))
  }
  const endButton = [...panelHost.querySelectorAll("button")].find((b) => b.textContent.trim() === "End")
  endButton ? endButton.click() : bad("no End button")
  await tick(200)
  await started
  fake.uninstall()
  pageErrors.length === 0 ? ok("no uncaught errors in the window") : bad("window errors: " + pageErrors.join("\n"))
  try {
    dispose()
  } catch {}
  fs.rmSync(tmp, { recursive: true, force: true })
  console.log(failures === 0 ? "\nheadless bundle check passed" : `\n${failures} headless check(s) failed`)
  process.exit(failures === 0 ? 0 : 1)
})().catch((e) => {
  console.error(e)
  process.exit(2)
})
