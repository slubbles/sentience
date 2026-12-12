/**
 * O5 — per-call scorecard from OpenCode Desktop's renderer logs, by engine.
 * Compares Phonic and Gemini on what matters in real work: length, drops and
 * rejoins, tool use, tool timeouts, interruptions and time to first audio.
 * Prints counts only: no transcript text, no settings, no secrets.
 *
 * Run with: node scripts/call-scorecard.cjs [logs folder] [--json out.json]
 * Default folder: %APPDATA%/ai.opencode.desktop/logs
 */
const fs = require("fs")
const os = require("os")
const path = require("path")

const args = process.argv.slice(2)
const jsonAt = args.indexOf("--json")
const jsonOut = jsonAt >= 0 ? args[jsonAt + 1] : undefined
const folder =
  args.find((arg, i) => !arg.startsWith("--") && (jsonAt < 0 || i !== jsonAt + 1)) ||
  path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "ai.opencode.desktop", "logs")

function files(dir) {
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return files(full)
    return /renderer\.log$/.test(entry.name) ? [full] : []
  })
}

const LINE = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})(?:\.\d+)?\].*?\[phonic-voice\] (.*)$/
const calls = []
let call = null
function begin(at) {
  call = { at, engine: "phonic", end: at, tools: {}, toolCalls: 0, timeouts: 0, interruptions: 0, localBargeIns: 0, rejoins: 0, closes: [], firstAudioMs: [], rejoinMs: [], micSilent: 0, billableSeconds: null }
  calls.push(call)
}
for (const file of files(folder).sort()) {
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = raw.match(LINE)
    if (!m) continue
    const [, at, text] = m
    // A call starts at its "engine:" line (newer logs) or its "session:" line
    // (older logs, which have no engine line; those calls are all Phonic).
    let x
    if ((x = text.match(/^engine: (phonic|gemini|grok)/))) {
      begin(at)
      call.engine = x[1]
      call.awaitingSession = true
      continue
    }
    if (text.startsWith("session:")) {
      if (call && call.awaitingSession) call.awaitingSession = false
      else begin(at)
      continue
    }
    if (!call && /^(open fresh|gemini engine:|grok engine:)/.test(text)) begin(at)
    if (!call) continue
    call.end = at
    if (text.startsWith("gemini engine: gemini")) call.engine = "gemini"
    else if (text.startsWith("grok engine: grok")) call.engine = "grok"
    else if ((x = text.match(/billable audio seconds total: ([\d.]+)/))) call.billableSeconds = Math.max(call.billableSeconds || 0, Number(x[1]))
    else if ((x = text.match(/^(?:gemini |grok )?tool_call ([a-z_]+)/))) {
      call.tools[x[1]] = (call.tools[x[1]] || 0) + 1
      call.toolCalls += 1
    } else if (/(?:gemini|grok) tool timed out/.test(text)) call.timeouts += 1
    else if (/recv interrupted_response/.test(text)) call.interruptions += 1
    else if (/gemini local barge-in|grok barge-in: cancelled/.test(text)) call.localBargeIns += 1
    else if (/^open reconnect|gemini rejoin start|gemini goAway received|grok rejoin start/.test(text)) call.rejoins += 1
    else if ((x = text.match(/^(?:gemini socket closed, code: |grok socket closed, code: |close )(\d{4})/))) call.closes.push(Number(x[1]))
    else if ((x = text.match(/time to first audio (\d+) ms/))) call.firstAudioMs.push(Number(x[1]))
    else if ((x = text.match(/rejoin done in (\d+) ms/))) call.rejoinMs.push(Number(x[1]))
    else if (/microphone is silent/.test(text)) call.micSilent += 1
  }
}
// Gemini tool calls are logged by the shared tool path too ("tool_call <name>").
const minutes = (c) => Math.max(0, (Date.parse(c.end.replace(" ", "T")) - Date.parse(c.at.replace(" ", "T"))) / 60000)
const pct = (list, p) => {
  if (list.length === 0) return null
  const sorted = [...list].sort((a, b) => a - b)
  // Nearest-rank percentile.
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))]
}
const rows = calls.map((c) => ({
  at: c.at,
  engine: c.engine,
  minutes: Number(minutes(c).toFixed(1)),
  toolCalls: c.toolCalls,
  timeouts: c.timeouts,
  interruptions: c.interruptions + c.localBargeIns,
  rejoins: c.rejoins,
  closes: c.closes.join(" "),
  billableSeconds: c.billableSeconds,
  firstAudioP50: pct(c.firstAudioMs, 0.5),
  firstAudioP90: pct(c.firstAudioMs, 0.9),
  rejoinP50: pct(c.rejoinMs, 0.5),
  rejoinMax: c.rejoinMs.length ? Math.max(...c.rejoinMs) : null,
  topTools: Object.entries(c.tools).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([n, k]) => `${n}:${k}`).join(" "),
}))
const byEngine = {}
const samples = {}
for (const c of calls) {
  const e = (samples[c.engine] ||= { firstAudio: [], rejoin: [] })
  e.firstAudio.push(...c.firstAudioMs)
  e.rejoin.push(...c.rejoinMs)
}
for (const row of rows) {
  const e = (byEngine[row.engine] ||= { calls: 0, minutes: 0, toolCalls: 0, timeouts: 0, interruptions: 0, rejoins: 0, billableSeconds: null })
  e.calls += 1
  e.minutes += row.minutes
  e.toolCalls += row.toolCalls
  e.timeouts += row.timeouts
  e.interruptions += row.interruptions
  e.rejoins += row.rejoins
  if (row.billableSeconds !== null) e.billableSeconds = (e.billableSeconds || 0) + row.billableSeconds
}
console.log(`# Voice call scorecard (${rows.length} calls from ${folder})\n`)
const v = (n) => (n === null || n === undefined ? "" : n)
console.log("| start | engine | min | tools | timeouts | interruptions | rejoins | closes | first audio p50 / p90 ms | rejoin p50 / max ms | billable audio s | top tools |")
console.log("|---|---|---|---|---|---|---|---|---|---|---|---|")
for (const r of rows) console.log(`| ${r.at} | ${r.engine} | ${r.minutes} | ${r.toolCalls} | ${r.timeouts} | ${r.interruptions} | ${r.rejoins} | ${r.closes} | ${v(r.firstAudioP50)} / ${v(r.firstAudioP90)} | ${v(r.rejoinP50)} / ${v(r.rejoinMax)} | ${v(r.billableSeconds)} | ${r.topTools} |`)
console.log("\n| engine | calls | minutes | tools | timeouts | interruptions | rejoins | first audio p50 / p90 ms | rejoin p50 / p90 ms | billable audio s |\n|---|---|---|---|---|---|---|---|---|---|")
for (const [engine, e] of Object.entries(byEngine)) {
  const m = samples[engine] || { firstAudio: [], rejoin: [] }
  e.firstAudioP50 = pct(m.firstAudio, 0.5)
  e.firstAudioP90 = pct(m.firstAudio, 0.9)
  e.rejoinP50 = pct(m.rejoin, 0.5)
  e.rejoinP90 = pct(m.rejoin, 0.9)
  console.log(`| ${engine} | ${e.calls} | ${e.minutes.toFixed(1)} | ${e.toolCalls} | ${e.timeouts} | ${e.interruptions} | ${e.rejoins} | ${v(e.firstAudioP50)} / ${v(e.firstAudioP90)} | ${v(e.rejoinP50)} / ${v(e.rejoinP90)} | ${e.billableSeconds === null ? "" : Number(e.billableSeconds.toFixed(2))} |`)
}
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ folder, rows, byEngine }, null, 1))
