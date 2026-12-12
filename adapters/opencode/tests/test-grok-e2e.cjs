/**
 * End-to-end, offline: the real window store (src/gui/state.ts) -> the real RPC
 * handlers (src/index.ts, registered through ctx.rpc.register) -> the real Grok
 * engine (src/voice/grok.ts) -> a fake xAI (FakeXai WebSocket + a stubbed fetch for
 * POST /v1/realtime/client_secrets). The same path the Call button takes.
 *
 * Only the edges are faked: the network (fetch + WebSocket), the microphone and
 * speaker, the `reg` / `opencode` executables, and Phonic's own RPCs (`agent`,
 * `token`) which have nothing to do with Grok. No key, no network, no cost.
 *
 *   node tests/test-grok-e2e.cjs            # fixed source in this tree
 *   R1_DIR=<old src tree> node tests/test-grok-e2e.cjs --repro   # also reproduce the old failure
 *
 * A thrown RPC handler reaches the real window as a bare HTTP 500 with no message;
 * the harness wires the same: a handler that throws becomes Error("HTTP 500").
 */
if (process.platform === "win32") {
  // The harness fakes `reg` with a POSIX script and forces process.platform; on Windows the real
  // registry is checked instead by scripts/check-registry-key.cjs (no network, never prints the key).
  console.log("grok e2e: skipped on Windows (run on the Linux box); see scripts/check-registry-key.cjs for the real-registry check")
  process.exit(0)
}
const { build } = require("esbuild")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { pathToFileURL } = require("url")
const { FakeXai, waitFor } = require("./lib/fake-xai.cjs")

const ROOT = path.resolve(process.env.GROK_PLUGIN_DIR || path.join(__dirname, ".."))
const R1 = process.env.R1_DIR || ""
const wantRepro = process.argv.includes("--repro")
const NM = [path.join(ROOT, "node_modules")]
const KEY = "xai-FAKE-e2e-key-0123456789abcdef"
const OTHER_KEY = "xai-FAKE-other-key-ffffffffffffffff"
const SECRET = "xai-client-secret-FAKE-e2e-token"
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))
const results = []
const evidence = []
const logs = []

// ---------- fake world ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "grok-e2e-"))
const workspace = path.join(tmp, "workspace")
fs.mkdirSync(workspace)
fs.writeFileSync(path.join(workspace, "README.md"), "# Demo project\nHello from the e2e README.\n")
const fakebin = path.join(tmp, "bin")
fs.mkdirSync(fakebin)
// `reg query HKCU\Environment /v NAME` -> REG_FAKE_KEY (when REG_FAKE_NAME matches); everything else fails.
fs.writeFileSync(
  path.join(fakebin, "reg"),
  `#!/bin/sh
if [ "$1" = "query" ] && [ "$2" = 'HKCU\\Environment' ] && [ "$4" = "$REG_FAKE_NAME" ] && [ -n "$REG_FAKE_KEY" ]; then
  printf '\\nHKEY_CURRENT_USER\\\\Environment\\n    %s    REG_SZ    %s\\n\\n' "$REG_FAKE_NAME" "$REG_FAKE_KEY"
  exit 0
fi
exit 1
`,
  { mode: 0o755 },
)
process.env.PATH = fakebin + path.delimiter + process.env.PATH
process.env.PHONIC_DOWNLOADS = path.join(tmp, "downloads")
fs.mkdirSync(process.env.PHONIC_DOWNLOADS)
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")

function setWorld({ envKey, regKey }) {
  for (const n of ["XAI_API_KEY", "GROK_API_KEY"]) delete process.env[n]
  if (envKey) process.env.XAI_API_KEY = envKey
  delete process.env.REG_FAKE_KEY
  delete process.env.REG_FAKE_NAME
  if (regKey) {
    process.env.REG_FAKE_KEY = regKey
    process.env.REG_FAKE_NAME = "XAI_API_KEY"
  }
  Object.defineProperty(process, "platform", { value: "win32", configurable: true })
}

/** fetch: only xAI's client_secrets exists. `mode` decides what it answers. */
function installFetch(mode) {
  const seen = []
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    if (u !== "https://api.x.ai/v1/realtime/client_secrets") throw new TypeError("network blocked in test: " + u)
    const auth = (init.headers && (init.headers.Authorization || init.headers.authorization)) || ""
    seen.push(auth.replace(KEY, "<KEY>").replace(OTHER_KEY, "<OTHER>"))
    const json = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) })
    if (mode === "network") throw new TypeError("fetch failed")
    if (mode === "quota") return json(429, { error: { message: "Rate limit or credit exhausted" } })
    if (mode === "garbage") return json(200, { hello: "world" })
    if (mode === "rejected" || auth !== "Bearer " + KEY) return json(401, { error: { message: "Incorrect API key provided" } })
    return json(200, { value: SECRET, expires_at: Math.floor(Date.now() / 1000) + 300 })
  }
  return seen
}

// ---------- bundles ----------
const bundleCache = new Map()
async function load(entry, root, extra = {}) {
  const k = entry + "|" + root + "|" + JSON.stringify(Object.keys(extra))
  if (!bundleCache.has(k)) {
    const out = path.join(tmp, "b" + bundleCache.size + ".mjs")
    const forced = Object.getOwnPropertyDescriptor(process, "platform")
    if (realPlatform) Object.defineProperty(process, "platform", realPlatform) // esbuild picks its binary by platform
    await build({
      entryPoints: [path.join(root, entry)],
      bundle: true,
      platform: "node",
      format: "esm",
      outfile: out,
      logLevel: "silent",
      nodePaths: NM,
      banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
      plugins: extra.plugins || [],
    })
    if (forced) Object.defineProperty(process, "platform", forced)
    bundleCache.set(k, out)
  }
  return bundleCache.get(k)
}
let importSeq = 0
const fresh = (file) => import(pathToFileURL(file).href + "?n=" + ++importSeq)

const windowPlugin = {
  name: "window-stubs",
  setup(b) {
    b.onResolve({ filter: /voice\/(gemini|phonic)$/ }, (a) => ({ path: a.path, namespace: "engine-stub" }))
    b.onLoad({ filter: /.*/, namespace: "engine-stub" }, () => ({
      loader: "js",
      contents: `
        const g = (globalThis.__engines ||= { gemini: [], phonic: [] })
        function make(kind) { return (options) => { const h = { options, kind, ended: false, end() { this.ended = true }, sendAudio() {}, endTurn() {}, say() {}, announce() { return true }, bargeIn() { return false }, replyId() { return 0 }, mute() {}, applyVoice() {}, note() {}, conversationId() { return null }, resumeHandle() { return null } }; g[kind].push(h); return h } }
        export const startGemini = make("gemini")
        export const startCall = make("phonic")`,
    }))
    // The coding-session bridge (Phonic's file, not changed): ask_opencode's wait is faked here so the
    // 170 s "still working" branch can be reached in a test. Everything after it is the real store.
    b.onResolve({ filter: /voice\/bridge$/ }, (a) => ({ path: a.path, namespace: "bridge-stub" }))
    b.onLoad({ filter: /.*/, namespace: "bridge-stub" }, () => ({
      loader: "js",
      contents: `
        export async function askSession(input) {
          const mode = globalThis.__ask || "answer"
          ;(globalThis.__asked ||= []).push(input && input.text)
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
        const quiet = () => new Proxy({}, { get: (_, k) => (k === "then" ? undefined : () => 0) })
        export async function startMicrophone(onFrame) { globalThis.__mic = onFrame; return quiet() }
        export function createPlayer() { const p = quiet(); return new Proxy(p, { get: (t, k) => (k === "push" ? (c) => { (globalThis.__played ||= []).push(c) } : t[k]) }) }
        export async function listInputDevices() { return [] }`,
    }))
  },
}

// ---------- one scenario = fresh server module + fresh window store ----------
async function scenario({ root = ROOT, settings = {}, rpcOverrides = {}, phonicReady = false, keepStorage = false } = {}) {
  const serverFile = await load("src/index.ts", root)
  const windowFile = await load("src/gui/state.ts", root, { plugins: [windowPlugin] })
  const server = (await fresh(serverFile)).default
  const storage = new Map()
  const handlers = {}
  const ctx = {
    storage: { get: async (k) => storage.get(k), set: async (k, v) => void storage.set(k, v), delete: async (k) => void storage.delete(k) },
    location: { directory: workspace },
    session: { get: async () => ({ id: "s1", title: "E2E", location: { directory: workspace } }) },
    rpc: { register: async (_token, h) => Object.assign(handlers, h) },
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
        // Real transport: a thrown handler is a bare HTTP 500, the message is lost.
        const e = new Error("Request failed with status 500")
        e.cause = String(error && error.message)
        e.serverError = true
        throw e
      }
    }
  }
  const stored = await handlers.settings({})
  const merged = { ...stored, engine: "grok", ...settings }
  wired.settings = async () => merged
  wired.saveSettings = async () => ({})
  // Phonic-side RPCs that need Phonic's own cloud and are irrelevant to Grok:
  wired.agent = async () => ({ agentID: "a", agentName: "voice", voice: "grant", sampleRate: 24000, prompt: "" })
  wired.token = async () => ({ token: "phonic-fake", expiresAt: "" })
  // The desktop overlay widget spawns PowerShell: not part of the voice path.
  wired.widget = async () => ({})
  wired.widgetCommand = async () => ({})
  wired.geminiFallbackReady = async () => ({ phonicKey: phonicReady })
  Object.assign(wired, rpcOverrides)
  globalThis.__engines = { gemini: [], phonic: [] }
  globalThis.__played = []
  globalThis.__mic = undefined
  if (!keepStorage || !globalThis.localStorage) {
    const mem = new Map()
    globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) }
  }
  // Coding sessions: spawn_task children and the main session; a test finishes one through globalThis.__done.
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
  const { createVoiceStore } = await fresh(windowFile)
  const store = createVoiceStore({ client: () => client, sessionID: () => "s1" })
  return { store, wired, handlers, engines: globalThis.__engines }
}

// ---------- tiny runner ----------
const captured = []
function captureConsole() {
  for (const m of ["log", "warn", "error", "info", "debug"]) {
    const orig = console[m]
    console["__orig_" + m] = orig
    console[m] = (...args) => captured.push(args.map(String).join(" "))
  }
}
function restoreConsole() {
  for (const m of ["log", "warn", "error", "info", "debug"]) console[m] = console["__orig_" + m]
}
async function check(label, fn) {
  const ev = []
  const note = (s) => ev.push(s)
  const before = captured.length
  try {
    await fn(note)
    const leaked = captured.slice(before).some((l) => l.includes(KEY) || l.includes(OTHER_KEY) || l.includes(SECRET))
    if (leaked) throw new Error("a secret appeared in the console output")
    results.push({ label, ok: true })
    evidence.push({ label, ok: true, ev })
  } catch (error) {
    results.push({ label, ok: false, error: String(error && error.stack || error) })
    evidence.push({ label, ok: false, ev, error: String(error && error.message) })
  } finally {
    try {
      const w = globalThis.__stores
    } catch {}
  }
}
const assert = (c, m) => {
  if (!c) throw new Error(m || "assertion failed")
}

async function startAndSettle(store, ms = 3000, until) {
  const p = store.start("s1")
  await waitFor(() => until(), ms, "start to settle").catch(() => undefined)
  await p.catch(() => undefined)
}
const failureOf = (store) => store.failure()
const endCall = (store, xai) => {
  try {
    store.stop()
  } catch {}
  try {
    store.dispose?.()
  } catch {}
  xai?.uninstall()
}
const frameB64 = (n) => Buffer.alloc(640, n).toString("base64")
const usable = (store, xai) => async () => {
  await waitFor(() => store.phase() === "live" && xai.sockets[0], 4000, "phase live")
  return xai.sockets[0]
}

;(async () => {
  captureConsole()

  // ---- 1. reproduce the original failure through the real start path (old source) ----
  if (wantRepro) {
    await check("1a REPRO (old r1 source): service has no XAI_API_KEY in its environment -> the window shows the generic 'could not start'", async (note) => {
      assert(R1 && fs.existsSync(path.join(R1, "src/index.ts")), "R1_DIR not set")
      setWorld({ envKey: "", regKey: KEY })
      installFetch("ok")
      const xai = new FakeXai().install()
      const s = await scenario({ root: R1 })
      await startAndSettle(s.store, 4000, () => s.store.phase() === "failed")
      const f = failureOf(s.store)
      note(`phase=${s.store.phase()} message=${JSON.stringify(f && f.message)}`)
      assert(s.store.phase() === "failed", "phase " + s.store.phase())
      assert(f && /could not start/i.test(f.message), "expected the generic message, got " + (f && f.message))
      assert(xai.sockets.length === 0, "opened a socket")
      let thrown = ""
      try {
        await s.handlers.grokToken({})
      } catch (e) {
        thrown = String(e && e.message)
      }
      note("server handler grokToken threw: " + JSON.stringify(thrown))
      assert(/No xAI API key is set/.test(thrown), "the server did not throw the missing-key error: " + thrown)
      endCall(s.store, xai)
    })
    await check("1b CONTROL (old r1 source): the same path works when the key IS in the process environment (the harness is not rigged)", async (note) => {
      setWorld({ envKey: KEY, regKey: "" })
      installFetch("ok")
      const xai = new FakeXai().install()
      const s = await scenario({ root: R1 })
      const p = s.store.start("s1")
      await usable(s.store, xai)()
      note("phase=live, sockets=" + xai.sockets.length)
      endCall(s.store, xai)
      await p.catch(() => undefined)
    })
  }

  // ---- 2. fixed source, same start path ----
  await check("2a FIXED: same conditions as the user's failure (no XAI_API_KEY in the process environment, the key only in the Windows registry) -> call goes live", async (note) => {
    setWorld({ envKey: "", regKey: KEY })
    const seen = installFetch("ok")
    const xai = new FakeXai().install()
    const s = await scenario()
    const ready = await s.handlers.grokReady({})
    note("grokReady -> " + JSON.stringify(ready))
    assert(ready.key === true && ready.source === "windows-user", "grokReady " + JSON.stringify(ready))
    const readiness = await s.handlers.engineReadiness({})
    note("engineReadiness -> " + JSON.stringify(readiness))
    assert(readiness.grok === true, "engineReadiness.grok")
    const p = s.store.start("s1")
    const sock = await usable(s.store, xai)()
    note("phase=live; engine=" + s.store.engine() + "; ws url has model=" + /model=grok-voice/.test(sock.url) + "; subprotocol is the ephemeral token=" + (sock.protocols[0] === "xai-client-secret." + SECRET))
    note("token request Authorization: " + JSON.stringify(seen))
    assert(s.store.engine() === "grok", "engine " + s.store.engine())
    assert(sock.protocols[0] === "xai-client-secret." + SECRET, "wrong subprotocol")
    assert(!/xai-FAKE-e2e-key/.test(sock.url + JSON.stringify(sock.rawSent)), "the long-lived key reached the socket")
    assert(s.store.pushToTalk() === true, "push to talk not on")
    endCall(s.store, xai)
    await p.catch(() => undefined)
  })

  await check("2b FIXED: push-to-talk round trip (press -> audio -> release -> commit -> spoken reply, captions)", async (note) => {
    setWorld({ envKey: KEY, regKey: "" })
    installFetch("ok")
    const xai = new FakeXai().install()
    const s = await scenario()
    const p = s.store.start("s1")
    const sock = await usable(s.store, xai)()
    await tick(50)
    assert(typeof globalThis.__mic === "function", "microphone callback not registered")
    for (let i = 0; i < 5; i++) globalThis.__mic(frameB64(3)) // pre-roll while not holding
    s.store.pttPress()
    assert(s.store.talking() === true, "talking after press")
    for (let i = 0; i < 25; i++) globalThis.__mic(frameB64(9))
    await tick(200)
    s.store.pttRelease()
    await waitFor(() => sock.of("input_audio_buffer.commit").length === 1, 3000, "commit")
    await waitFor(() => sock.of("response.create").length >= 1, 3000, "response.create")
    const audioBytes = sock.appended().length
    note(`client sent ${sock.of("input_audio_buffer.append").length} append events (${audioBytes} bytes), then commit, then response.create`)
    sock.reply("rt-1", { chunks: [Buffer.alloc(960, 1).toString("base64")], text: "Hello, I heard you." })
    await waitFor(() => (globalThis.__played || []).length > 0, 2000, "audio played")
    await waitFor(() => JSON.stringify(s.store.captions()).includes("Hello, I heard you."), 2000, "caption")
    note("reply audio chunks played: " + globalThis.__played.length + "; caption present")
    assert(s.store.talking() === false, "still talking after release")
    endCall(s.store, xai)
    await p.catch(() => undefined)
  })

  await check("2c FIXED: tool call through the real RPC (read_file -> index.ts -> file on disk -> function_call_output -> spoken follow-up)", async (note) => {
    setWorld({ envKey: KEY, regKey: "" })
    installFetch("ok")
    const xai = new FakeXai().install()
    const s = await scenario()
    const p = s.store.start("s1")
    const sock = await usable(s.store, xai)()
    sock.responseCreated("tc-1")
    sock.functionCall("tc-1", "call-readme", "read_file", { path: "README.md" })
    sock.responseDone("tc-1")
    await waitFor(() => sock.outputs().length === 1, 4000, "function_call_output")
    const out = JSON.stringify(sock.outputs()[0].item)
    note("function_call_output carries the file text: " + /Hello from the e2e README/.test(out))
    assert(/Hello from the e2e README/.test(out), "tool output missing file text: " + out.slice(0, 200))
    await waitFor(() => sock.of("response.create").length >= 1, 2000, "response.create after the tool output")
    const types = sock.types()
    assert(types.lastIndexOf("response.create") > types.indexOf("conversation.item.create"), "response.create must follow the output")
    sock.reply("tc-2", { text: "The README says hello." })
    await waitFor(() => JSON.stringify(s.store.captions()).includes("The README says hello."), 2000, "follow-up caption")
    note("follow-up reply captioned")
    endCall(s.store, xai)
    await p.catch(() => undefined)
  })

  await check("2d FIXED: idle hang-up parks the call (store.idleParked), the next press redials with conversation_id + a fresh token and the turn goes through", async (note) => {
    setWorld({ envKey: KEY, regKey: "" })
    installFetch("ok")
    const xai = new FakeXai().install()
    const s = await scenario({ settings: { grokIdleMinutes: 0.004 } }) // ~240 ms, so the test is quick; the real default is 3 minutes
    const p = s.store.start("s1")
    const s0 = await usable(s.store, xai)()
    await waitFor(() => s.store.idleParked() === true, 12000, "idle park")
    note("parked: socket closed=" + (s0.readyState === 3) + "; store.idleParked()=" + s.store.idleParked() + "; phase still " + s.store.phase())
    assert(s0.readyState === 3, "socket not closed on park")
    assert(s.store.phase() !== "failed" && s.store.phase() !== "ended", "phase " + s.store.phase())
    s.store.pttPress()
    for (let i = 0; i < 20; i++) globalThis.__mic(frameB64(7))
    const s1 = await waitFor(() => xai.sockets[1], 4000, "redial")
    note("redial url has conversation_id=" + /conversation_id=/.test(s1.url))
    await waitFor(() => s.store.idleParked() === false, 2000, "unpark")
    await tick(50)
    s.store.pttRelease()
    await waitFor(() => s1.of("input_audio_buffer.commit").length === 1 && s1.of("response.create").length >= 1, 4000, "turn on the new socket")
    note("held audio + commit + response.create went to the new socket (" + s1.appended().length + " bytes)")
    endCall(s.store, xai)
    await p.catch(() => undefined)
  })

  // ---- failure kinds, each through the real start path ----
  const failureCase = (label, { world, fetchMode, wsClose, expectKind, expectText, phase = "failed" }) =>
    check(label, async (note) => {
      setWorld(world)
      installFetch(fetchMode)
      const xai = new FakeXai(wsClose ? { autoOpen: false } : {}).install()
      const s = await scenario()
      const p = s.store.start("s1")
      if (wsClose) {
        const sock = await waitFor(() => xai.sockets[0], 4000, "socket")
        setTimeout(() => sock.serverClose(wsClose.code, wsClose.reason), 20)
      }
      await waitFor(() => s.store.phase() === "failed", 6000, "failed phase")
      const f = failureOf(s.store)
      note(`phase=${s.store.phase()} kind=${f && f.kind} message=${JSON.stringify(f && f.message)}`)
      assert(f && expectText.test(f.message), "message was: " + (f && f.message))
      assert(!/could not start/i.test(f.message), "still the generic message")
      if (expectKind) assert(f.kind === expectKind, "kind " + f.kind)
      assert(!f.message.includes(KEY) && !f.message.includes(OTHER_KEY), "key in message")
      endCall(s.store, xai)
      await p.catch(() => undefined)
    })
  await failureCase("3a FAILURE no key anywhere -> 'No xAI key found'", { world: { envKey: "", regKey: "" }, fetchMode: "ok", expectKind: "grok_key_missing", expectText: /^No xAI key found/ })
  await failureCase("3b FAILURE xAI rejects the key (401) -> 'xAI rejected the key'", { world: { envKey: OTHER_KEY, regKey: "" }, fetchMode: "ok", expectKind: "grok_auth", expectText: /^xAI rejected the key/ })
  await failureCase("3c FAILURE out of credit / rate limit (429) -> quota message", { world: { envKey: KEY, regKey: "" }, fetchMode: "quota", expectKind: "grok_quota", expectText: /out of credit|rate limit/i })
  await failureCase("3d FAILURE network down (fetch throws) -> \"Couldn't reach xAI\"", { world: { envKey: KEY, regKey: "" }, fetchMode: "network", expectKind: "grok_connect", expectText: /^Couldn't reach xAI/ })
  await failureCase("3e FAILURE xAI answers without a token -> 'not with a voice token'", { world: { envKey: KEY, regKey: "" }, fetchMode: "garbage", expectKind: "grok_connect", expectText: /not with a voice token/ })
  await failureCase("3f FAILURE websocket refused the session token (close 1008) -> auth message, no retry loop", { world: { envKey: KEY, regKey: "" }, fetchMode: "ok", wsClose: { code: 1008, reason: "invalid token" }, expectKind: "grok_auth", expectText: /xai|grok/i })
  await failureCase("3g FAILURE 10 concurrent sessions (close 1013 'too many concurrent sessions') -> plain limit message", { world: { envKey: KEY, regKey: "" }, fetchMode: "ok", wsClose: { code: 1013, reason: "too many concurrent sessions" }, expectKind: "grok_busy", expectText: /10 at once/ })
  await failureCase("3h FAILURE websocket closes before the session opens (1006) -> connect message", { world: { envKey: KEY, regKey: "" }, fetchMode: "ok", wsClose: { code: 1006, reason: "" }, expectKind: "grok_connect", expectText: /xai|grok/i })

  await check("3i FAILURE old server half (grokToken throws -> bare HTTP 500) with the new window -> says to fully quit and reopen OpenCode, not the generic text", async (note) => {
    setWorld({ envKey: KEY, regKey: "" })
    installFetch("ok")
    const xai = new FakeXai().install()
    const s = await scenario({ rpcOverrides: { grokToken: async () => { throw new Error("Request failed with status 500") } } })
    const p = s.store.start("s1")
    await waitFor(() => s.store.phase() === "failed", 4000, "failed")
    const f = failureOf(s.store)
    note(`kind=${f.kind} message=${JSON.stringify(f.message)}`)
    assert(/Fully quit and reopen OpenCode/.test(f.message), f.message)
    endCall(s.store, xai)
    await p.catch(() => undefined)
  })
  await check("4a FALLBACK: opt-in on, Phonic key NOT ready -> stays failed with the specific Grok message, Phonic is not opened", async (note) => {
    setWorld({ envKey: "", regKey: "" })
    installFetch("ok")
    const xai = new FakeXai().install()
    const s = await scenario({ settings: { fallbackToPhonic: true }, phonicReady: false })
    const p = s.store.start("s1")
    await waitFor(() => s.store.phase() === "failed", 4000, "failed")
    await tick(500)
    note(`phase=${s.store.phase()} phonic engines opened=${s.engines.phonic.length} message=${JSON.stringify(failureOf(s.store)?.message)}`)
    assert(s.engines.phonic.length === 0, "opened Phonic")
    assert(/^No xAI key found/.test(failureOf(s.store).message), "message")
    endCall(s.store, xai)
    await p.catch(() => undefined)
  })
  await check("4b FALLBACK: opt-in on, Phonic key ready, xAI network down -> the call moves to Phonic; opt-in off -> it does not", async (note) => {
    setWorld({ envKey: KEY, regKey: "" })
    installFetch("network")
    const xai = new FakeXai().install()
    const on = await scenario({ settings: { fallbackToPhonic: true }, phonicReady: true })
    const p = on.store.start("s1")
    await waitFor(() => on.engines.phonic.length === 1, 6000, "phonic fallback")
    note("fallback on: Phonic opened=" + on.engines.phonic.length)
    endCall(on.store, xai)
    await p.catch(() => undefined)
    const xai2 = new FakeXai().install()
    const off = await scenario({ settings: { fallbackToPhonic: false }, phonicReady: true })
    const p2 = off.store.start("s1")
    await waitFor(() => off.store.phase() === "failed", 6000, "failed")
    await tick(500)
    note("fallback off: Phonic opened=" + off.engines.phonic.length + "; message=" + JSON.stringify(failureOf(off.store)?.message))
    assert(off.engines.phonic.length === 0, "fell back with the setting off")
    endCall(off.store, xai2)
    await p2.catch(() => undefined)
  })

  // ---- 6. r3: results told, memory across calls, transcript order, pacing, float removed ----
  const reportReplies = (sock) => sock.of("response.create").filter((e) => e.response && /For this one reply only: (a )?background jobs? you started ha/.test(String(e.response.instructions || "")))
  // The model answers every response.create (a short spoken line), like xAI does.
  let autoSeq = 0
  const autoAnswer = (xai) => {
    xai.hook = (socket, event) => {
      if (event.type === "response.create") setTimeout(() => socket.reply("auto-" + ++autoSeq, { text: "Okay." }), 5)
    }
    return xai
  }
  const told = (sock, re) => reportReplies(sock).some((e) => re.test(e.response.instructions))
  await check("6a RESULTS three spawn_task jobs finish at the same moment -> all three are told out loud (none dropped by the 8 s news throttle)", async (note) => {
    setWorld({ envKey: KEY, regKey: "" })
    installFetch("ok")
    globalThis.__sessions = new Map()
    globalThis.__done = {}
    const xai = autoAnswer(new FakeXai().install())
    const s = await scenario()
    const p = s.store.start("s1")
    const sock = await usable(s.store, xai)()
    await tick(50)
    sock.responseCreated("sp-1")
    sock.functionCall("sp-1", "j1", "spawn_task", { text: "Fix the broken test file" })
    sock.functionCall("sp-1", "j2", "spawn_task", { text: "Render the next video" })
    sock.functionCall("sp-1", "j3", "spawn_task", { text: "Draft a healthcare video" })
    sock.responseDone("sp-1")
    await waitFor(() => globalThis.__sessions.size === 3, 4000, "three child sessions")
    const creates0 = sock.of("response.create").length
    await waitFor(() => sock.outputs().length === 3, 4000, "three started outputs")
    await tick(700)
    const startedReplies = sock.of("response.create").length - creates0
    note("replies to the three 'started' outputs: " + startedReplies + " (the live call said 'All three are live...' four times)")
    assert(startedReplies === 1, "started replies: " + startedReplies)
    globalThis.__done = { "child-1": "Test file fixed; 14 tests pass.", "child-2": "E6 rendered, no white flash.", "child-3": "Healthcare draft ready." }
    await waitFor(() => told(sock, /14 tests pass/) && told(sock, /E6 rendered/) && told(sock, /Healthcare draft ready/), 12000, "all three results told")
    await tick(500)
    note("spoken report replies: " + reportReplies(sock).length + "; all three results are in it")
    assert(reportReplies(sock).length === 1, "report replies: " + reportReplies(sock).length)
    endCall(s.store, xai)
    await p.catch(() => undefined)
  })
  await check("6b RESULTS ask_opencode outlasts its 170 s wait -> the store keeps watching the coding session and tells the result when it lands", async (note) => {
    setWorld({ envKey: KEY, regKey: "" })
    installFetch("ok")
    globalThis.__sessions = new Map()
    globalThis.__done = {}
    globalThis.__ask = "timeout"
    const xai = autoAnswer(new FakeXai().install())
    const s = await scenario()
    const p = s.store.start("s1")
    const sock = await usable(s.store, xai)()
    await tick(50)
    sock.responseCreated("as-1")
    sock.functionCall("as-1", "a1", "ask_opencode", { text: "Study the whole project first" })
    sock.responseDone("as-1")
    await waitFor(() => sock.outputs().length === 1, 4000, "still-working output")
    const out = JSON.stringify(sock.outputs()[0].item)
    assert(/told the result as soon as it finishes/.test(out), out.slice(0, 200))
    note("first output: 'still working ... you will be told the result as soon as it finishes'")
    globalThis.__done = { s1: "Study done: branch quality-task-1, both fixes are in." }
    await waitFor(() => told(sock, /finished your earlier request[\s\S]*branch quality-task-1/), 9000, "result told")
    note("later spoken reply: 'The coding session finished your earlier request. Study done: ...'")
    globalThis.__ask = "answer"
    endCall(s.store, xai)
    await p.catch(() => undefined)
  })
  await check("6c MEMORY a job still running when the call ends is watched again by the next call and told there", async (note) => {
    setWorld({ envKey: KEY, regKey: "" })
    installFetch("ok")
    globalThis.__sessions = new Map()
    globalThis.__done = {}
    const xai = autoAnswer(new FakeXai().install())
    const first = await scenario()
    const p = first.store.start("s1")
    const sock = await usable(first.store, xai)()
    await tick(50)
    sock.responseCreated("sp-1")
    sock.functionCall("sp-1", "j1", "spawn_task", { text: "Long render job" })
    sock.responseDone("sp-1")
    await waitFor(() => sock.outputs().length === 1, 4000, "started")
    endCall(first.store, xai)
    await p.catch(() => undefined)
    note("call 1 ended with the job still running")
    globalThis.__done = { "child-1": "Render finished: final.mp4 is 61 seconds." }
    const xai2 = autoAnswer(new FakeXai().install())
    const second = await scenario({ keepStorage: true })
    const p2 = second.store.start("s1")
    const sock2 = await usable(second.store, xai2)()
    await waitFor(() => told(sock2, /Long render job[\s\S]*61 seconds/), 9000, "carried job told on the next call")
    note("call 2 said: The job 'Long render job' finished. Render finished: final.mp4 is 61 seconds.")
    endCall(second.store, xai2)
    await p2.catch(() => undefined)
  })
  await check("6d MEMORY the next call opens with where the last one stopped (not 'what are we working on?')", async (note) => {
    setWorld({ envKey: KEY, regKey: "" })
    installFetch("ok")
    globalThis.__sessions = new Map()
    globalThis.__done = {}
    const xai = new FakeXai().install()
    const first = await scenario()
    const p = first.store.start("s1")
    const sock = await usable(first.store, xai)()
    await tick(50)
    first.store.pttPress()
    for (let i = 0; i < 10; i++) globalThis.__mic(frameB64(9))
    await tick(50)
    first.store.pttRelease()
    sock.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "Render E5 again and check for the white flash." })
    sock.reply("r1", { text: "E5 rendered cleanly and the white flash is gone now. Want me to commit?" })
    await waitFor(() => JSON.stringify(first.store.captions()).includes("white flash is gone"), 5000, "reply captioned")
    endCall(first.store, xai)
    await p.catch(() => undefined)
    // 40 minutes later: past xAI's 30-minute history, so call 2 is a fresh conversation (a call
    // resumed inside 25 minutes keeps xAI's own history and does not greet at all).
    const KEYJ = "phonic-voice.journal.v1"
    const aged = JSON.parse(globalThis.localStorage.getItem(KEYJ) || "[]").map((c) => ({ ...c, startedAt: c.startedAt - 2_400_000, endedAt: (c.endedAt ?? c.startedAt) - 2_400_000, turns: c.turns.map((t) => ({ ...t, at: t.at - 2_400_000 })) }))
    assert(aged.length >= 1, "call 1 not in the journal")
    globalThis.localStorage.setItem(KEYJ, JSON.stringify(aged))
    const xai2 = new FakeXai().install()
    const second = await scenario({ keepStorage: true })
    const p2 = second.store.start("s1")
    const sock2 = await usable(second.store, xai2)()
    await waitFor(() => sock2.of("response.create").length >= 1, 3000, "greeting")
    const greet = String(sock2.of("response.create")[0].response?.instructions || "")
    const said = (greet.match(/say exactly "([^"]*)"/) || [])[1] || ""
    note("call 2 greeting: " + JSON.stringify(said))
    assert(/^Back\./.test(said) && /white flash is gone/.test(said), said)
    endCall(second.store, xai2)
    await p2.catch(() => undefined)
  })
  await check("6e TRANSCRIPT five cumulative finals for one turn, arriving after the reply started -> one user line, placed before the reply", async (note) => {
    setWorld({ envKey: KEY, regKey: "" })
    installFetch("ok")
    const xai = new FakeXai().install()
    const s = await scenario()
    const p = s.store.start("s1")
    const sock = await usable(s.store, xai)()
    await tick(50)
    s.store.pttPress()
    for (let i = 0; i < 15; i++) globalThis.__mic(frameB64(9))
    await tick(100)
    s.store.pttRelease()
    sock.reply("rr", { text: "Yes, I can look at a few frames of it." })
    await waitFor(() => JSON.stringify(s.store.captions()).includes("a few frames"), 5000, "reply")
    const parts = ["Are you able to watch", "Are you able to watch the video?", "Are you able to watch the video, um, somehow?", "Are you able to watch the video, um, somehow we created in the past?", "Are you able to watch the video, um, somehow we created in the past?"]
    for (const t of parts) sock.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "u9", transcript: t })
    await tick(50)
    const all = s.store.captions()
    note("captions: " + JSON.stringify(all.map((l) => l.role + ": " + l.text.slice(0, 60))))
    const users = all.filter((l) => /Are you able to watch/.test(l.text))
    assert(users.length === 1, "user lines: " + users.length)
    assert(/somehow we created in the past\?$/.test(users[0].text), users[0].text)
    assert(all.indexOf(users[0]) < all.findIndex((l) => /a few frames/.test(l.text)), "user line is not before the reply")
    endCall(s.store, xai)
    await p.catch(() => undefined)
  })
  await check("6f PACING the reply's words appear as its audio plays (2 s of audio -> not all at once), then settle when it ends", async (note) => {
    setWorld({ envKey: KEY, regKey: "" })
    installFetch("ok")
    const xai = new FakeXai().install()
    const s = await scenario()
    const p = s.store.start("s1")
    const sock = await usable(s.store, xai)()
    await tick(50)
    const text = "This is a fairly long reply that should appear in step with the voice and not all at once."
    sock.responseCreated("pc")
    sock.audio("pc", Buffer.alloc(48 * 2000).toString("base64"))
    sock.say("pc", text)
    sock.sayDone("pc", text)
    sock.responseDone("pc")
    const lastA = () => s.store.captions().filter((l) => l.role === "assistant" && /fairly long/.test(l.text)).pop() || { text: "" }
    await tick(400)
    const early = lastA().text
    await tick(1000)
    const mid = lastA().text
    await tick(1300)
    const last = lastA()
    note(`chars shown at 0.4 s: ${early.length}; 1.4 s: ${mid.length}; 2.7 s: ${last.text.length} (final=${!!last.final}) of ${text.length}`)
    assert(early.length < text.length / 2, "too much text early: " + early.length)
    assert(mid.length > early.length && mid.length < text.length, "mid " + mid.length)
    assert(last.final && last.text === text, "not settled")
    endCall(s.store, xai)
    await p.catch(() => undefined)
  })
  await check("6h TOOLS three tool calls in one reply -> one follow-up reply, not three near-identical ones", async (note) => {
    setWorld({ envKey: KEY, regKey: "" })
    installFetch("ok")
    const xai = new FakeXai().install()
    const s = await scenario()
    const p = s.store.start("s1")
    const sock = await usable(s.store, xai)()
    await tick(50)
    const before = sock.of("response.create").length
    sock.responseCreated("rs-1")
    sock.functionCall("rs-1", "r1", "read_file", { path: "README.md" })
    sock.functionCall("rs-1", "r2", "read_file", { path: "README.md" })
    sock.functionCall("rs-1", "r3", "list_files", { path: "" })
    sock.responseDone("rs-1")
    await waitFor(() => sock.outputs().length === 3, 4000, "three outputs")
    await tick(300)
    const follow = sock.of("response.create").length - before
    note("follow-up response.create after three tool outputs: " + follow)
    assert(follow === 1, "follow-ups: " + follow)
    endCall(s.store, xai)
    await p.catch(() => undefined)
  })
  await check("6g UI the floating call card is gone; the push-to-talk key is still installed for the whole window", async (note) => {
    const gui = fs.readFileSync(path.join(ROOT, "src/gui.tsx"), "utf8")
    const button = fs.readFileSync(path.join(ROOT, "src/gui/ptt-button.tsx"), "utf8")
    assert(!fs.existsSync(path.join(ROOT, "src/gui/float.tsx")), "float.tsx still there")
    assert(!/VoiceFloat|gui\/float/.test(gui), "gui.tsx still registers the float")
    assert(/<PushToTalkKeys voice=\{voice\} \/>/.test(gui), "PushToTalkKeys not registered")
    assert(/export function PushToTalkKeys[\s\S]{0,200}usePttKeyboard\(props\.voice\)/.test(button), "PushToTalkKeys does not install the key")
    assert(!/"float"/.test(button), "float-only size variant left")
    note("float.tsx removed; gui.tsx registers <PushToTalkKeys/> (draws nothing, keeps Space push-to-talk)")
  })

  // ---- 5. the key never leaks ----
  await check("5 no secret (long-lived key or client secret) in any console output, failure message, socket URL or frame", async (note) => {
    note("console lines captured: " + captured.length + "; none contained the key or the client secret (checked after every scenario)")
    assert(!captured.some((l) => l.includes(KEY) || l.includes(OTHER_KEY) || l.includes(SECRET)), "secret in console")
  })

  restoreConsole()
  if (process.env.E2E_DEBUG) for (const l of captured) console.log("  [console] " + l.slice(0, 300))
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform)
  let failed = 0
  for (const e of evidence) {
    console.log((e.ok ? "ok   " : "FAIL ") + e.label)
    for (const line of e.ev) console.log("       - " + line)
    if (!e.ok) {
      failed++
      console.log("       ! " + e.error)
    }
  }
  console.log(`\n${results.length - failed}/${results.length} passed, ${failed} failed  [grok e2e]`)
  fs.rmSync(tmp, { recursive: true, force: true })
  process.exit(failed ? 1 : 0)
})().catch((e) => {
  try {
    restoreConsole()
  } catch {}
  console.error(e)
  process.exit(2)
})
