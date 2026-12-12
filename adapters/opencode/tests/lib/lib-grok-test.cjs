/**
 * Shared helpers for the Grok engine tests and the live harness.
 *
 * Engine selection (printed at the top of every run):
 *   GROK_ENGINE=real   bundle src/voice/grok.ts with esbuild and test that (fails if it is missing)
 *   GROK_ENGINE=mock   test lib/mock-grok-engine.cjs (a reference written from INTERFACE.md)
 *   (unset)            real when grok.ts is found, else mock
 *
 * Plugin source root, first hit wins:
 *   $GROK_PLUGIN_DIR, ../work, ../base, ../../  (the folder that holds src/gui/state.ts)
 */
const fs = require("fs")
const os = require("os")
const path = require("path")
const { pathToFileURL } = require("url")

const testsDir = path.join(__dirname, "..")

function candidateRoots() {
  const list = []
  if (process.env.GROK_PLUGIN_DIR) list.push(path.resolve(process.env.GROK_PLUGIN_DIR))
  list.push(path.join(testsDir, "..", "work"), path.join(testsDir, "..", "base"), path.join(testsDir, ".."))
  return list
}
function pluginRoot() {
  const roots = candidateRoots().filter((r) => fs.existsSync(path.join(r, "src", "gui", "state.ts")))
  // Prefer a root that already has the engine.
  return roots.find((r) => fs.existsSync(path.join(r, "src", "voice", "grok.ts"))) || roots[0] || null
}

function findEsbuild() {
  const tries = [() => require("esbuild")]
  for (const r of candidateRoots()) tries.push(() => require(path.join(r, "node_modules", "esbuild")))
  tries.push(() => require("/workspace/gemini-parity/work/node_modules/esbuild"))
  for (const t of tries) {
    try {
      return t()
    } catch {}
  }
  throw new Error("esbuild not found: run `npm install` in the plugin folder or set GROK_PLUGIN_DIR")
}

/** Bundles a TS entry (relative to the plugin root) and imports it. */
async function bundle(entry) {
  const root = pluginRoot()
  if (!root) throw new Error("plugin source not found (set GROK_PLUGIN_DIR)")
  const { buildSync } = findEsbuild()
  const outdir = fs.mkdtempSync(path.join(os.tmpdir(), "grok-test-"))
  buildSync({
    entryPoints: [path.join(root, entry)],
    bundle: true,
    platform: "node",
    format: "esm",
    outdir,
    outExtension: { ".js": ".mjs" },
    logLevel: "silent",
  })
  const name = path.basename(entry).replace(/\.tsx?$/, "")
  const mod = await import(pathToFileURL(path.join(outdir, name + ".mjs")).href)
  fs.rmSync(outdir, { recursive: true, force: true })
  return mod
}

async function loadEngine() {
  const root = pluginRoot()
  const hasReal = !!root && fs.existsSync(path.join(root, "src", "voice", "grok.ts"))
  const want = process.env.GROK_ENGINE || (hasReal ? "real" : "mock")
  if (want === "real") {
    if (!hasReal) throw new Error("GROK_ENGINE=real but src/voice/grok.ts was not found under " + (root || "(no plugin root)"))
    const mod = await bundle("src/voice/grok.ts")
    if (typeof mod.startGrok !== "function") throw new Error("grok.ts does not export startGrok")
    return { kind: "real", startGrok: mod.startGrok, GROK_WS_URL: mod.GROK_WS_URL, root, file: path.join(root, "src/voice/grok.ts") }
  }
  const mock = require("./mock-grok-engine.cjs")
  return { kind: "mock", startGrok: mock.startGrok, GROK_WS_URL: mock.GROK_WS_URL, root, file: path.join(__dirname, "mock-grok-engine.cjs") }
}

/** The exact tool array inlineTools() returns, evaluated from state.ts (same trick as the Gemini tests). */
function realTools() {
  const root = pluginRoot()
  if (!root) throw new Error("plugin source not found (set GROK_PLUGIN_DIR)")
  const source = fs.readFileSync(path.join(root, "src/gui/state.ts"), "utf8")
  const start = source.indexOf("function inlineTools()")
  const open = source.indexOf("return [", start) + 7
  const close = source.indexOf('] as StartCallOptions["tools"]', open)
  if (start < 0 || close < 0) throw new Error("inlineTools() not found in state.ts")
  return new Function("return [" + source.slice(open + 1, close) + "]")()
}
const toolName = (t) => ("tool_schema" in t ? t.tool_schema.function.name : t.name)
/** Copy of the tool list with some tools' timeouts overridden (ms), for the timeout tests. */
function withTimeouts(tools, overrides) {
  return tools.map((t) => {
    const ms = overrides[toolName(t)]
    if (ms === undefined) return t
    return "tool_schema" in t ? { ...t, tool_call_output_timeout_ms: ms } : { ...t, timeoutMs: ms }
  })
}

// ---------- audio helpers: 16 kHz PCM16, 20 ms = 640 bytes ----------
const FRAME_BYTES = 640
/** One 20 ms frame whose bytes are all `n`, so order and loss are checkable after base64. */
const frame = (n) => Buffer.alloc(FRAME_BYTES, n & 0xff).toString("base64")
async function feed(handle, ms, startAt = 1, realtime = false) {
  const frames = Math.round(ms / 20)
  const sent = []
  for (let i = 0; i < frames; i++) {
    const f = frame(startAt + i)
    sent.push(Buffer.from(f, "base64"))
    handle.sendAudio(f)
    if (realtime) await tick(20)
  }
  return Buffer.concat(sent)
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------- tiny check runner with pending/mock awareness ----------
const state = { failures: 0, passed: 0, skipped: 0, rows: [], kind: "mock" }
async function check(name, fn, opts = {}) {
  const label = opts.group ? `[${opts.group}] ${name}` : name
  try {
    const r = await fn()
    if (r && r.skip) {
      state.skipped += 1
      state.rows.push({ name: label, status: "SKIP", note: r.skip })
      console.log("skip " + label + "\n     " + r.skip)
      return
    }
    state.passed += 1
    const status = state.kind === "real" ? "PASS" : "MOCK"
    state.rows.push({ name: label, status })
    console.log((status === "PASS" ? "ok   " : "mock ") + label)
  } catch (error) {
    state.failures += 1
    const msg = error && error.message ? error.message : String(error)
    state.rows.push({ name: label, status: "FAIL", note: msg })
    console.log("FAIL " + label + "\n     " + msg)
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message)
}
function eq(actual, expected, what) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a !== b) throw new Error(`${what}: expected ${b}, got ${a}`)
}
function finish(label, extra = {}) {
  const total = state.passed + state.failures + state.skipped
  const word = state.kind === "real" ? "passed" : "passed against the MOCK engine (pending real engine)"
  console.log(`\n${state.passed}/${total} ${word}, ${state.failures} failed, ${state.skipped} skipped  [${label}]`)
  if (extra.jsonOut) fs.writeFileSync(extra.jsonOut, JSON.stringify({ kind: state.kind, passed: state.passed, failed: state.failures, skipped: state.skipped, rows: state.rows }, null, 1))
  process.exit(state.failures > 0 ? 1 : 0)
}

module.exports = { testsDir, pluginRoot, bundle, loadEngine, realTools, withTimeouts, toolName, frame, feed, FRAME_BYTES, tick, check, assert, eq, finish, state }
