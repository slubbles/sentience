/**
 * Grok caption pacing (src/gui/grok-captions.ts) and the carry-over store
 * (src/gui/grok-carry.ts). Pure modules, fake clock, no network.
 */
const { buildSync } = require("esbuild")
const fs = require("fs")
const os = require("os")
const path = require("path")
const root = path.resolve(process.env.GROK_PLUGIN_DIR || path.join(__dirname, ".."))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "grok-test-captions-"))
function load(rel) {
  const out = path.join(tmp, path.basename(rel) + ".cjs")
  buildSync({ entryPoints: [path.join(root, rel)], bundle: true, platform: "node", format: "cjs", outfile: out, logLevel: "silent" })
  return require(out)
}
const P = load("src/gui/grok-captions.ts")
const C = load("src/gui/grok-carry.ts")
let failed = 0
let passed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log("ok   " + name)
  } catch (e) {
    failed++
    console.log("FAIL " + name + "\n     " + (e && e.message))
  }
}
const assert = (c, m) => {
  if (!c) throw new Error(m)
}
// 1 s of 24 kHz PCM16 = 48000 bytes
const audio = (ms) => Buffer.alloc(Math.round(ms * 48)).toString("base64")

function rig() {
  let now = 1_000_000
  const shown = []
  const played = []
  const p = P.createCaptionPacer({
    now: () => now,
    play: (b) => played.push(P.chunkMs(b)),
    show: (t) => shown.push(t),
    setInterval: () => 1,
    clearInterval: () => {},
  })
  return { p, shown, played, advance: (ms) => { now += ms; p.tick() }, last: () => shown[shown.length - 1] }
}

;(async () => {
  await check("chunkMs: 48 bytes per ms at 24 kHz PCM16", () => {
    assert(Math.abs(P.chunkMs(audio(1000)) - 1000) < 0.1, String(P.chunkMs(audio(1000))))
  })
  await check("words are revealed as the audio plays, not when the text arrives", () => {
    const r = rig()
    const text = "one two three four five six seven eight nine ten"
    r.p.audio(audio(2000))
    r.p.transcript({ role: "assistant", text, final: false })
    assert(r.shown.length === 0, "shown before any audio played: " + JSON.stringify(r.shown))
    r.advance(150 + 1000) // lead + half the audio
    const half = r.last()
    assert(half && !half.final && half.text.length > 10 && half.text.length < text.length - 10, "half way: " + JSON.stringify(half))
    assert(text.startsWith(half.text) && !half.text.endsWith(" "), "cut mid-word: " + half.text)
    r.p.transcript({ role: "assistant", text, final: true })
    assert(!r.last().final, "settled before the audio finished")
    r.advance(1100)
    assert(r.last().final && r.last().text === text, "not settled after the audio: " + JSON.stringify(r.last()))
  })
  await check("a finished reply with no audio (text only, or cut) shows at once", () => {
    const r = rig()
    r.p.transcript({ role: "assistant", text: "Hello.", final: true })
    assert(r.last().final && r.last().text === "Hello.", JSON.stringify(r.shown))
  })
  await check("user lines pass straight through", () => {
    const r = rig()
    r.p.transcript({ role: "user", text: "hi", final: true })
    assert(r.last().role === "user" && r.last().text === "hi", JSON.stringify(r.shown))
  })
  await check("audio is metered: never more than ~2.5 s queued in the player (its own limit drops the queue at 4 s)", () => {
    const r = rig()
    for (let i = 0; i < 100; i++) r.p.audio(audio(100)) // 10 s arriving at once
    const handed = r.played.reduce((a, b) => a + b, 0)
    assert(handed <= 2600 + 150, "handed " + handed)
    assert(r.p.waitingMs() > 7000, "waiting " + r.p.waitingMs())
    for (let t = 0; t < 120; t++) r.advance(100)
    const all = r.played.reduce((a, b) => a + b, 0)
    assert(Math.abs(all - 10000) < 1, "not all audio played: " + all)
    assert(r.p.waitingMs() === 0, "left waiting")
  })
  await check("barge-in flush drops waiting audio and settles the line", () => {
    const r = rig()
    for (let i = 0; i < 60; i++) r.p.audio(audio(100))
    r.p.transcript({ role: "assistant", text: "a long reply that was cut", final: false })
    r.p.flush()
    assert(r.p.waitingMs() === 0, "audio still waiting")
    assert(r.last().final && r.last().text === "a long reply that was cut", JSON.stringify(r.last()))
  })
  await check("carry: results and jobs survive a save/load, merge without duplicates, and expire", () => {
    const m = new Map()
    const st = { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) }
    const now = 5_000_000_000
    C.addToCarry(st, "s1", { results: [{ text: "r1", at: now }], jobs: [{ id: "j1", title: "fix", startedAt: now }] }, now)
    C.addToCarry(st, "s1", { results: [{ text: "r2", at: now }], jobs: [{ id: "j1", title: "fix", startedAt: now }, { id: "main", title: "x", startedAt: now, main: true }] }, now)
    const got = C.loadCarry(st, "s1", now + 1000)
    assert(got.results.map((r) => r.text).join() === "r1,r2", JSON.stringify(got))
    assert(got.jobs.length === 2 && got.jobs[1].main === true, JSON.stringify(got.jobs))
    assert(C.loadCarry(st, "s2", now).results.length === 0, "leaked across sessions")
    const later = C.loadCarry(st, "s1", now + 25 * 3600_000)
    assert(later.results.length === 0 && later.jobs.length === 0, "did not expire")
    C.saveCarry(st, "s1", { results: [], jobs: [] })
    assert(!m.has("phonic-voice:grok-carry:s1"), "empty carry not removed")
  })
  await check("carry: the finished line names the job, or the coding session for an ask that outlasted its wait", () => {
    assert(/^The job "fix tests" finished\. All pass\.$/.test(C.jobFinishedLine({ title: "fix tests" }, "All pass.")), "child")
    assert(/^The coding session finished your earlier request\./.test(C.jobFinishedLine({ title: "x", main: true }, "Done.")), "main")
  })
  fs.rmSync(tmp, { recursive: true, force: true })
  console.log(`\n${passed}/${passed + failed} passed, ${failed} failed  [grok captions + carry]`)
  process.exit(failed ? 1 : 0)
})()
