/**
 * Real-registry check for the Grok server half. No network, never prints the key.
 *
 * Runs the real src/index.ts handlers (grokReady, engineReadiness, grokToken) in a process whose
 * environment has NO XAI_API_KEY / GROK_API_KEY, the way the lingering `opencode serve --service`
 * process looks, and requires that the key is found in the Windows User environment (HKCU)
 * through the real reg.exe. fetch is stubbed: it only accepts the client_secrets URL, and checks
 * that the Authorization header carries the same key the registry holds (REF_XAI, set by the
 * caller from [Environment]::GetEnvironmentVariable) without ever printing it.
 *
 *   $env:REF_XAI = [Environment]::GetEnvironmentVariable('XAI_API_KEY','User'); node scripts/check-registry-key.cjs
 */
const { build } = require("esbuild")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { pathToFileURL } = require("url")

const root = path.resolve(__dirname, "..")
const ref = process.env.REF_XAI || ""
for (const n of ["XAI_API_KEY", "GROK_API_KEY", "REF_XAI"]) delete process.env[n]
let failed = 0
const line = (ok, text) => {
  console.log((ok ? "ok   " : "FAIL ") + text)
  if (!ok) failed++
}

;(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "grok-reg-"))
  const out = path.join(tmp, "index.mjs")
  await build({
    entryPoints: [path.join(root, "src/index.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: out,
    logLevel: "silent",
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  })
  // Box-only rehearsal: pretend to be Windows after bundling (CHECK_FORCE_WIN32=1 with a fake `reg` on PATH).
  if (process.env.CHECK_FORCE_WIN32 === "1") Object.defineProperty(process, "platform", { value: "win32", configurable: true })
  line(ref.length > 0, "the Windows User environment holds XAI_API_KEY (reference read by the caller; value not shown)")
  line(!process.env.XAI_API_KEY && !process.env.GROK_API_KEY, "this process has no XAI_API_KEY / GROK_API_KEY in its environment")
  const sent = []
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) !== "https://api.x.ai/v1/realtime/client_secrets") throw new TypeError("network blocked: " + url)
    const auth = (init.headers && (init.headers.Authorization || init.headers.authorization)) || ""
    sent.push(auth)
    return { ok: true, status: 200, json: async () => ({ value: "xai-client-secret-FAKE" }), text: async () => "{}" }
  }
  const handlers = {}
  const store = new Map()
  const plugin = (await import(pathToFileURL(out).href)).default
  await plugin.setup({
    storage: { get: async (k) => store.get(k), set: async (k, v) => void store.set(k, v), delete: async (k) => void store.delete(k) },
    location: { directory: root },
    session: { get: async () => undefined },
    rpc: { register: async (_t, h) => Object.assign(handlers, h) },
    log: { info() {}, warn() {}, error() {} },
    on: () => () => {},
    scope: { addFinalizer() {} },
  })
  const ready = await handlers.grokReady({})
  line(ready.key === true && ready.source === "windows-user", `grokReady -> key=${ready.key} source=${ready.source}`)
  const readiness = await handlers.engineReadiness({})
  line(readiness.grok === true, `engineReadiness -> grok=${readiness.grok} gemini=${readiness.gemini} phonic=${readiness.phonic}`)
  const minted = await handlers.grokToken({})
  line(typeof minted.token === "string" && minted.token === "xai-client-secret-FAKE" && !minted.problem, `grokToken -> token minted (problem=${minted.problem || "none"})`)
  line(sent.length === 1 && sent[0] === "Bearer " + ref, "the Authorization header carried exactly the registry key (compared, not printed)")
  line(!JSON.stringify([ready, readiness, minted]).includes(ref), "no RPC result contains the key")
  fs.rmSync(tmp, { recursive: true, force: true })
  console.log(failed ? `\n${failed} registry check(s) failed` : "\nregistry fallback works with no inherited XAI_API_KEY")
  process.exit(failed ? 1 : 0)
})().catch((e) => {
  console.error(String(e && e.message))
  process.exit(2)
})
