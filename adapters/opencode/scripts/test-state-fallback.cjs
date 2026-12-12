/**
 * Round 5: drives the real window store (state.ts) offline, with fake engines
 * and a fake RPC, to check the Gemini fallback decisions end to end:
 *  - a Gemini failure waits up to 2 s for the Phonic key check, and the phase
 *    "failed" that follows does not release the call in the meantime;
 *  - a Phonic 4013 that reaches the window as "The voice connection was
 *    closed (4013)." on a Phonic-started call is remembered as out of credit, and
 *    "The voice connection was rejected by Phonic." is not.
 */
const { build } = require("esbuild")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { pathToFileURL } = require("url")
const { root, check, assert, finish, tick } = require("./lib-gemini-test.cjs")

const engine = {
  name: "voice-engine-stub",
  setup(build) {
    build.onResolve({ filter: /voice\/(gemini|phonic)$/ }, (args) => ({ path: args.path, namespace: "engine-stub" }))
    build.onLoad({ filter: /.*/, namespace: "engine-stub" }, () => ({
      loader: "js",
      contents: `
        const g = (globalThis.__engines ||= { gemini: [], phonic: [] })
        function make(kind) {
          return (options) => {
            const h = { options, ended: false, end() { this.ended = true }, sendAudio() {}, endTurn() {}, say() {}, announce() { return true }, bargeIn() { return false }, replyId() { return 0 }, mute() {}, applyVoice() {}, note() {}, conversationId() { return null }, resumeHandle() { return null } }
            g[kind].push(h)
            return h
          }
        }
        export const startGemini = make("gemini")
        export const startCall = make("phonic")
      `,
    }))
    build.onResolve({ filter: /voice\/audio$/ }, (args) => ({ path: args.path, namespace: "audio-stub" }))
    build.onLoad({ filter: /.*/, namespace: "audio-stub" }, () => ({
      loader: "js",
      contents: `
        const stub = () => new Proxy({}, { get: (_, k) => (k === "then" ? undefined : () => 0) })
        export async function startMicrophone() { return stub() }
        export function createPlayer() { return stub() }
        export async function listInputDevices() { return [] }
      `,
    }))
  },
}

async function bundle() {
  const outdir = fs.mkdtempSync(path.join(os.tmpdir(), "phonic-state-test-"))
  await build({
    entryPoints: [path.join(root, "src/gui/state.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    outdir,
    outExtension: { ".js": ".mjs" },
    logLevel: "silent",
    plugins: [engine],
  })
  const mod = await import(pathToFileURL(path.join(outdir, "state.mjs")).href)
  fs.rmSync(outdir, { recursive: true, force: true })
  return mod
}

const memoryStore = () => {
  const m = new Map()
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }
}

async function scenario(keyCheck) {
  globalThis.__engines = { gemini: [], phonic: [] }
  globalThis.localStorage = memoryStore()
  const rpc = {
    settings: async () => ({ engine: "gemini", fallbackToPhonic: true }),
    geminiToken: async () => ({ token: "g", url: "", model: "gemini-4-live" }),
    token: async () => ({ token: "p", expiresAt: "" }),
    agent: async () => ({ agentID: "a", agentName: "voice", voice: "v", sampleRate: 24000, prompt: "" }),
    memory: async () => ({ facts: [] }),
    callState: async () => ({ text: "" }),
    geminiFallbackReady: () => keyCheck(),
    saveJournal: async () => ({}),
  }
  const client = { rpc: () => rpc, session: { get: async () => ({ id: "s1", title: "T", directory: "/p" }) } }
  const { createVoiceStore } = await bundle()
  const store = createVoiceStore({ client: () => client, sessionID: () => "s1" })
  await store.start("s1")
  await tick(20)
  return { store, engines: globalThis.__engines }
}

const emit = (h, event) => h.options.handlers.onEvent(event)
const drop = { type: "failure", failure: { kind: "connection_closed", message: "The Gemini connection closed (1011) and could not be restored." } }
const auth = { type: "failure", failure: { kind: "gemini_auth", message: "Gemini refused the session token (1008)." } }
const failed = { type: "phase", phase: "failed" }

;(async () => {
  await check("round 5 fix 1: key check resolves false within 2 s -> one Gemini retry", async () => {
    const s = await scenario(() => new Promise((r) => setTimeout(() => r({ phonicKey: false }), 300)))
    const g = s.engines.gemini[0]
    assert(g, "no gemini engine started")
    emit(g, drop)
    emit(g, failed)
    await tick(800)
    assert(s.engines.gemini.length === 2, `gemini starts: ${s.engines.gemini.length}`)
    assert(s.engines.phonic.length === 0, "opened Phonic")
    assert(s.store.phase() !== "failed", "ended the call")
  })

  await check("round 5 fix 1: key check still pending at 2 s -> one Gemini retry", async () => {
    const s = await scenario(() => new Promise(() => {}))
    const g = s.engines.gemini[0]
    emit(g, drop)
    emit(g, failed)
    await tick(1000)
    assert(s.engines.gemini.length === 1, "did not wait for the key check")
    await tick(1600)
    assert(s.engines.gemini.length === 2, `gemini starts: ${s.engines.gemini.length}`)
    assert(s.engines.phonic.length === 0, "opened Phonic")
  })

  await check("round 5 fix 1: an auth failure in the wait ends the call, no Phonic", async () => {
    const s = await scenario(() => new Promise(() => {}))
    const g = s.engines.gemini[0]
    emit(g, auth)
    emit(g, failed)
    await tick(2600)
    assert(s.engines.gemini.length === 1, `retried Gemini ${s.engines.gemini.length - 1} time(s)`)
    assert(s.engines.phonic.length === 0, "opened Phonic")
    assert(s.store.phase() === "failed", "phase " + s.store.phase())
    assert(/refused|auth/i.test(s.store.failure()?.message ?? ""), "no clear auth message: " + JSON.stringify(s.store.failure()))
  })

  async function phonicStarted(failure) {
    globalThis.__engines = { gemini: [], phonic: [] }
    globalThis.localStorage = memoryStore()
    const rpc = {
      settings: async () => ({ engine: "phonic", fallbackToPhonic: true }),
      token: async () => ({ token: "p", expiresAt: "" }),
      geminiToken: async () => ({ token: "g", url: "", model: "gemini-4-live" }),
      agent: async () => ({ agentID: "a", agentName: "voice", voice: "v", sampleRate: 24000, prompt: "" }),
      memory: async () => ({ facts: [] }),
      callState: async () => ({ text: "" }),
      saveJournal: async () => ({}),
    }
    const client = { rpc: () => rpc, session: { get: async () => ({ id: "s1", title: "T", directory: "/p" }) } }
    const mod = await bundle()
    const store = mod.createVoiceStore({ client: () => client, sessionID: () => "s1" })
    await store.start("s1")
    await tick(20)
    const p = globalThis.__engines.phonic[0]
    assert(p, "no phonic engine started")
    emit(p, { type: "failure", failure })
    const tuning = await bundleTuning()
    return { tuning, flagged: tuning.phonicOutOfCreditSince(Date.now(), globalThis.localStorage) !== undefined }
  }

  await check("round 6: a Phonic-started 'closed (4013)' sets the 12 h flag and the next plan is retry-gemini", async () => {
    const r = await phonicStarted({ kind: "connection_closed", message: "The voice connection closed (4013)." })
    assert(r.flagged, "4013 close not remembered")
    const plan = r.tuning.geminiFailurePlan({ kind: "connection_closed", fallbackOn: true, alreadyOnFallback: false, retriedGemini: false, phonicKey: true, outOfCreditSince: r.tuning.phonicOutOfCreditSince(Date.now(), globalThis.localStorage) })
    assert(plan === "retry-gemini", "next plan: " + plan)
  })

  await check("round 6: a Phonic-started 'rejected by Phonic' (other codes) does NOT set the flag", async () => {
    const r = await phonicStarted({ kind: "rejected", message: "The voice connection was rejected by Phonic." })
    assert(!r.flagged, "the rejected wording was taken as out of credit")
    assert(!r.tuning.isPhonicCreditFailure("rejected", "The voice connection was rejected by Phonic.", true), "helper matches the rejected wording")
    assert(r.tuning.isPhonicCreditFailure("connection_closed", "The voice connection closed (4013).", true), "helper misses 4013")
    assert(!r.tuning.isPhonicCreditFailure("connection_closed", "The voice connection closed (4013).", false), "helper ignores the Phonic-started gate")
  })

  finish("state fallback")
})().catch((error) => {
  console.log("error:", error && error.stack ? error.stack : error)
  process.exit(1)
})

async function bundleTuning() {
  const outdir = fs.mkdtempSync(path.join(os.tmpdir(), "phonic-state-test-"))
  await build({ entryPoints: [path.join(root, "src/gui/gemini-tuning.ts")], bundle: true, platform: "node", format: "esm", outdir, outExtension: { ".js": ".mjs" }, logLevel: "silent" })
  const mod = await import(pathToFileURL(path.join(outdir, "gemini-tuning.mjs")).href)
  fs.rmSync(outdir, { recursive: true, force: true })
  return mod
}
