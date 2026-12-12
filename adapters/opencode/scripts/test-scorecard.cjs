/**
 * Unit test for call-scorecard.cjs: first-audio p50 and p90 and rejoin times,
 * per call and per engine, from a synthetic renderer log. Offline.
 */
const { execFileSync } = require("child_process")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { check, assert, finish } = require("./lib-gemini-test.cjs")

;(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phonic-scorecard-test-"))
  const lines = ["[2026-12-10 01:00:00.000] [info] [phonic-voice] engine: gemini"]
  for (let i = 1; i <= 10; i += 1) lines.push(`[2026-12-10 01:0${i - 1}:10.000] [info] [phonic-voice] gemini time to first audio ${i * 100} ms after the caller's last words`)
  lines.push("[2026-12-10 01:09:30.000] [info] [phonic-voice] gemini rejoin start after close 1011 attempt 1")
  lines.push("[2026-12-10 01:09:31.000] [info] [phonic-voice] gemini rejoin done in 820 ms; resending 3 mic frames and 0 tool results")
  lines.push("[2026-12-10 01:09:50.000] [info] [phonic-voice] gemini rejoin start after close 1011 attempt 2")
  lines.push("[2026-12-10 01:09:52.000] [info] [phonic-voice] gemini rejoin done in 1500 ms; resending 0 mic frames and 0 tool results")
  // A Grok call: engine line from the window, the engine's own lines, a rejoin (its "grok engine:" line must not start a new call).
  lines.push("[2026-12-10 02:00:00.000] [info] [phonic-voice] engine: grok")
  lines.push("[2026-12-10 02:00:01.000] [info] [phonic-voice] grok engine: grok, model: grok-voice-latest (new session)")
  lines.push("[2026-12-10 02:00:05.000] [info] [phonic-voice] grok tool_call read_file")
  lines.push("[2026-12-10 02:00:06.000] [info] [phonic-voice] grok time to first audio 700 ms after the caller's last words")
  lines.push("[2026-12-10 02:00:07.000] [info] [phonic-voice] grok billable audio seconds total: 4.5")
  lines.push("[2026-12-10 02:01:00.000] [info] [phonic-voice] grok rejoin start after close 1011 attempt 1")
  lines.push("[2026-12-10 02:01:01.000] [info] [phonic-voice] grok engine: grok, model: grok-voice-latest (resuming)")
  lines.push("[2026-12-10 02:01:01.500] [info] [phonic-voice] grok rejoin done in 600 ms; resending 0 mic frames and 0 queued messages")
  lines.push("[2026-12-10 02:02:00.000] [info] [phonic-voice] grok billable audio seconds total: 12.25")
  lines.push("[2026-12-10 02:03:00.000] [info] [phonic-voice] grok call ended after 180000 ms with 1 rejoins; billable audio seconds total: 12.25")
  fs.mkdirSync(path.join(dir, "a"))
  fs.writeFileSync(path.join(dir, "a", "renderer.log"), lines.join("\r\n"))
  const json = path.join(dir, "out.json")
  const text = execFileSync(process.execPath, [path.join(__dirname, "call-scorecard.cjs"), dir, "--json", json], { encoding: "utf8" })
  const out = JSON.parse(fs.readFileSync(json, "utf8"))
  fs.rmSync(dir, { recursive: true, force: true })

  await check("per-call first-audio p50 and p90 (nearest rank)", () => {
    assert(out.rows[0].firstAudioP50 === 500, "p50 " + out.rows[0].firstAudioP50)
    assert(out.rows[0].firstAudioP90 === 900, "p90 " + out.rows[0].firstAudioP90)
  })
  await check("per-call rejoin time p50 and max", () => {
    assert(out.rows[0].rejoins === 2, "rejoins " + out.rows[0].rejoins)
    assert(out.rows[0].rejoinP50 === 820 && out.rows[0].rejoinMax === 1500, JSON.stringify(out.rows[0]))
  })
  await check("per-engine p50/p90 for first audio and rejoins", () => {
    const g = out.byEngine.gemini
    assert(g.firstAudioP50 === 500 && g.firstAudioP90 === 900, JSON.stringify(g))
    assert(g.rejoinP50 === 820 && g.rejoinP90 === 1500, JSON.stringify(g))
    assert(/p50 \/ p90/.test(text) && /rejoin p50/.test(text), "table headers missing")
  })
  await check("grok calls: engine, tools, rejoins and the billable audio seconds total", () => {
    const g = out.rows.filter((r) => r.engine === "grok")
    assert(out.rows.length === 2 && g.length === 1, "rows " + JSON.stringify(out.rows.map((r) => r.engine)))
    assert(g[0].toolCalls === 1 && g[0].rejoins === 1 && g[0].rejoinP50 === 600 && g[0].firstAudioP50 === 700, JSON.stringify(g[0]))
    assert(g[0].billableSeconds === 12.25, "billable " + g[0].billableSeconds)
    assert(out.byEngine.grok.billableSeconds === 12.25, JSON.stringify(out.byEngine.grok))
    assert(out.rows[0].billableSeconds === null, "gemini row has billable seconds")
    assert(/billable audio s/.test(text), "billable column missing")
  })
  finish("scorecard")
})()
