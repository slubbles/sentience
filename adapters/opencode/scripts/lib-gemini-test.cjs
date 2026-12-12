/**
 * Shared helpers for the offline Gemini tests: bundle the real modules with
 * esbuild, read the real tool list out of state.ts, and a fake WebSocket that
 * records what the engine sends. No network, no API key.
 */
const { buildSync } = require("esbuild")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { pathToFileURL } = require("url")

const root = path.join(__dirname, "..")

async function load(entries) {
  const out = {}
  for (const entry of entries) {
    // One build per entry, so every bundle lands flat in its own folder.
    const outdir = fs.mkdtempSync(path.join(os.tmpdir(), "phonic-gemini-test-"))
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
    out[name] = await import(pathToFileURL(path.join(outdir, name + ".mjs")).href)
    fs.rmSync(outdir, { recursive: true, force: true }) // loaded; leave no litter in Temp
  }
  return out
}

/** The exact tool array `inlineTools()` returns, evaluated from the source. */
function realTools() {
  const source = fs.readFileSync(path.join(root, "src/gui/state.ts"), "utf8")
  const start = source.indexOf("function inlineTools()")
  const open = source.indexOf("return [", start) + 7
  const close = source.indexOf('] as StartCallOptions["tools"]', open)
  if (start < 0 || close < 0) throw new Error("inlineTools() not found in state.ts")
  return new Function("return [" + source.slice(open + 1, close) + "]")()
}

class FakeSocket {
  static OPEN = 1
  static instances = []
  constructor(url) {
    this.url = url
    this.readyState = 0
    this.sent = []
    this.listeners = {}
    this.closed = null
    FakeSocket.instances.push(this)
  }
  addEventListener(type, fn) {
    ;(this.listeners[type] ||= []).push(fn)
  }
  fire(type, event) {
    for (const fn of this.listeners[type] || []) fn(event)
  }
  open() {
    this.readyState = 1
    this.fire("open", {})
  }
  receive(message) {
    this.fire("message", { data: JSON.stringify(message) })
  }
  serverClose(code, reason = "") {
    this.readyState = 3
    this.fire("close", { code, reason })
  }
  send(data) {
    this.sent.push(JSON.parse(data))
  }
  close(code, reason) {
    this.readyState = 3
    this.closed = { code, reason }
  }
  messages(key) {
    return this.sent.filter((message) => key in message)
  }
}

function installFakeSocket() {
  FakeSocket.instances = []
  globalThis.WebSocket = FakeSocket
  return FakeSocket
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

let failures = 0
const results = []
async function check(name, fn) {
  try {
    await fn()
    results.push("ok   " + name)
    console.log("ok   " + name)
  } catch (error) {
    failures += 1
    console.log("FAIL " + name + "\n     " + (error && error.message ? error.message : error))
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message)
}
function finish(label) {
  if (failures > 0) {
    console.log(`\n${failures} ${label} check(s) failed`)
    process.exit(1)
  }
  console.log(`\nall ${label} checks passed`)
  process.exit(0)
}

module.exports = { root, load, realTools, installFakeSocket, tick, check, assert, finish }
