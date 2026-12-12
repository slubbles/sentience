/**
 * D8 — LIVE 60-minute soak on the real gemini.ts. Streams an open microphone
 * (silence) with spoken probes, and checks the call survives Google's 8-10
 * minute drops without losing the thread. Free tier, or about $1.40 paid.
 *
 *   node scripts/soak-gemini.cjs                    dry run
 *   node scripts/soak-gemini.cjs --live [--minutes 60] [--out soak.json]
 *
 * Pass: at least (minutes / 15) rotations or rejoins, the remembered word is
 * recalled at about 25 % and 90 % of the run, a tool call works after a
 * rotation, and no tool result is delivered twice.
 */
const fs = require("fs")
const path = require("path")
const { load, realTools, root } = require("./lib-gemini-test.cjs")
const live = require("./lib-gemini-live.cjs")

const args = process.argv.slice(2)
const isLive = args.includes("--live")
const minutes = args.includes("--minutes") ? Number(args[args.indexOf("--minutes") + 1]) : 60
const out = args.includes("--out") ? args[args.indexOf("--out") + 1] : path.join(root, "gemini-soak-report.json")

;(async () => {
  const { gemini } = await load(["src/voice/gemini.ts"])
  const tools = realTools()
  const pre = live.prerequisites()
  console.log("bundle: ok, tools:", tools.length, "minutes:", minutes)
  console.log("prerequisites:", JSON.stringify(pre))
  if (!isLive) {
    const ready = pre.node22WebSocket && pre.ffmpeg && pre.windowsSpeech && pre.googleKeyFound && minutes > 0
    console.log(ready ? "\ndry run ok: ready for --live" : "\ndry run: NOT ready for --live")
    process.exit(ready ? 0 : 1)
  }
  const key = live.readGoogleKey()
  const dir = live.tmp()
  const clips = {
    remember: live.speech("Please remember this word for later: pineapple. Just say okay.", dir),
    ask: live.speech("What was the word I asked you to remember?", dir),
    tool: live.speech("Read the README file and tell me in one sentence what it is.", dir),
    counting: live.speech("Count out loud from one to thirty, slowly, one number per sentence.", dir),
    build: live.speech("Ask OpenCode what the current build number is, and tell me as soon as it answers.", dir),
  }
  const logs = []
  const original = console.log
  const rotStarts = []
  const rotDones = []
  console.log = (...parts) => {
    if (typeof parts[0] === "string" && parts[0].startsWith("[phonic-voice]")) {
      const text = parts.join(" ")
      logs.push({ at: Date.now(), text })
      if (/goAway received/.test(text) || /rejoin start/.test(text)) rotStarts.push(Date.now())
      if (/rejoin done/.test(text)) rotDones.push(Date.now())
    } else original(...parts)
  }
  // Server-side view of the barge-in probe: message kinds and times only, no content.
  const BaseSocket = globalThis.WebSocket
  const spy = { on: false, t0: 0, events: [] }
  globalThis.WebSocket = class SpySocket extends BaseSocket {
    constructor(...args) {
      super(...args)
      this.addEventListener("message", (event) => {
        if (!spy.on) return
        try {
          const raw = typeof event.data === "string" ? event.data : event.data instanceof ArrayBuffer ? new TextDecoder().decode(event.data) : ""
          const sc = JSON.parse(raw).serverContent
          if (!sc) return
          const audio = (sc.modelTurn?.parts ?? []).some((part) => part.inlineData?.data)
          spy.events.push({ ms: Date.now() - spy.t0, audio, interrupted: sc.interrupted === true, turnComplete: sc.turnComplete === true, generationComplete: sc.generationComplete === true })
        } catch {
          // Not JSON: ignore.
        }
      })
    }
  }
  let out_ = ""
  let audioChunks = 0
  const toolIds = []
  const toolWindows = []
  let blockProbeOn = false
  let askProbe = { on: false, base: 0, result: null, overlapped: false }
  const note = (text) => original(`progress ${((Date.now() - t0) / 60000).toFixed(1)} min: ${text}`)
  const handle = gemini.startGemini({
    token: await live.mintToken(key),
    refreshToken: () => live.mintToken(key),
    systemPrompt: "You are a voice assistant for a coding project. Keep replies to one short sentence unless asked to count. Use tools when asked.",
    tools,
    thinking: "minimal",
    turnTaking: "patient",
    recap: () => "Developer: Please remember this word for later: pineapple.",
    handlers: {
      onAudio() {
        audioChunks += 1
      },
      onEvent: (event) => {
        if (event.type === "transcript" && event.transcript.final && event.transcript.role === "assistant") out_ += " " + event.transcript.text
      },
      onTool: async (call) => {
        toolIds.push(call.id)
        const started = Date.now()
        const startedRot = rotStarts.length
        if (call.name === "ask_opencode" && askProbe.on && askProbe.result === null) {
          // The answer lands right as a rotation starts, so it is held across the resume.
          const base = askProbe.base
          while (rotStarts.length <= base && Date.now() - started < 165_000) await new Promise((r) => setTimeout(r, 200))
          askProbe.overlapped = rotStarts.length > base
          await new Promise((r) => setTimeout(r, 400))
          askProbe.result = Date.now()
          note(`ask_opencode answered (rotation overlapped: ${askProbe.overlapped})`)
          return { answer: "The current build number is 4417 and all tests passed." }
        }
        if (call.name === "read_file") {
          if (blockProbeOn) await new Promise((r) => setTimeout(r, 5000))
          const text = fs.readFileSync(path.join(root, "README.md"), "utf8").slice(0, 1500)
          toolWindows.push({ name: call.name, from: started, to: Date.now(), rotationDuring: rotStarts.length > startedRot || rotDones.some((d) => d >= started && d <= Date.now()) })
          return { text }
        }
        return { ok: true }
      },
    },
  })
  const t0 = Date.now()
  const probes = []
  async function waitUntil(time) {
    await live.silence(handle, Math.max(0, time - Date.now()))
  }
  async function probe(name, pcm, expect, listen = 12_000) {
    const before = out_.length
    await live.stream(handle, pcm)
    await live.silence(handle, listen)
    const said = out_.slice(before)
    const result = { name, minute: Number(((Date.now() - t0) / 60000).toFixed(1)), pass: expect ? expect.test(said) : true, said: said.trim().slice(0, 160) }
    probes.push(result)
    note(`${name}: ${result.pass ? "pass" : "FAIL"}`)
    return result
  }
  async function bargeInProbe() {
    spy.events = []
    spy.on = true
    spy.t0 = Date.now()
    const before = audioChunks
    await live.stream(handle, clips.counting)
    // Wait for the reply to start, then talk over it 2.5 s later.
    const waitStart = Date.now()
    while (audioChunks === before && Date.now() - waitStart < 20_000) await live.silence(handle, 200)
    await live.silence(handle, 2500)
    const at = Date.now() - spy.t0
    const acted = handle.bargeIn()
    const clientAudioBefore = audioChunks
    await live.silence(handle, 8000)
    spy.on = false
    const after = spy.events.filter((e) => e.ms >= at)
    const serverAudioAfter = after.filter((e) => e.audio)
    const lastServerAudio = serverAudioAfter.length ? serverAudioAfter[serverAudioAfter.length - 1].ms - at : 0
    const ended = after.find((e) => e.interrupted || e.turnComplete || e.generationComplete)
    const result = {
      name: "barge-in",
      engineActed: acted,
      clientAudioChunksAfterBargeIn: audioChunks - clientAudioBefore,
      serverAudioChunksAfterBargeIn: serverAudioAfter.length,
      lastServerAudioMsAfterBargeIn: lastServerAudio,
      serverEndedReplyMsAfterBargeIn: ended ? ended.ms - at : null,
      serverEndKind: ended ? (ended.interrupted ? "interrupted" : ended.turnComplete ? "turnComplete" : "generationComplete") : null,
      // Generation stopped if the server ended the reply within 3 s and stopped sending audio soon after.
      stoppedGeneration: !!ended && ended.ms - at < 3000 && lastServerAudio < 3000,
    }
    result.pass = acted === true && result.clientAudioChunksAfterBargeIn === 0
    probes.push({ ...result, said: "" })
    note(`barge-in: acted=${acted}, server audio after=${result.serverAudioChunksAfterBargeIn}, ended=${result.serverEndKind} at ${result.serverEndedReplyMsAfterBargeIn} ms`)
    return result
  }

  const total = minutes * 60_000
  const marks = [5, 25, 55].map((m) => ({ name: `recall-${m}min`, time: t0 + (m / 60) * total, done: false }))
  let remembered = false
  let bargeDone = false
  let askDone = false
  let blockDone = false
  let askExpect = null
  const end = t0 + total
  await live.silence(handle, 3000)
  await probe("remember", clips.remember, /okay|ok|sure|got it|remember/i)
  remembered = true
  await bargeInProbe()
  bargeDone = true
  while (Date.now() < end) {
    await live.silence(handle, 500)
    const now = Date.now()
    const due = marks.find((m) => !m.done && now >= m.time)
    if (due) {
      due.done = true
      await probe(due.name, clips.ask, /pineapple/i)
      continue
    }
    const nearMark = marks.some((m) => !m.done && m.time - now < 3 * 60_000 && m.time - now > -60_000)
    // WHEN_IDLE across a resume: ask a little before the next rotation (period learned from the last two).
    if (!askDone && rotStarts.length >= 3 && !nearMark) {
      const gap = rotStarts[rotStarts.length - 1] - rotStarts[rotStarts.length - 2]
      const nextAt = rotStarts[rotStarts.length - 1] + gap
      if (gap > 120_000 && now >= nextAt - 100_000 && now < nextAt - 20_000 && end - now > gap) {
        askDone = true
        askProbe = { on: true, base: rotStarts.length, result: null, overlapped: false }
        const rec = await probe("when-idle-across-rotation (ask)", clips.build, null, 6_000)
        // The answer arrives around the rotation; give it time to be spoken after the resume.
        const deadline = Date.now() + 150_000
        let said = ""
        while (Date.now() < deadline && Date.now() < end) {
          await live.silence(handle, 1000)
          said = out_.slice(out_.length - 600)
          if (askProbe.result !== null && /4417|four.?four.?one.?seven|forty.?four/i.test(said) && Date.now() - askProbe.result > 1000) break
        }
        const heard = askProbe.result !== null && /4417|four.?four.?one.?seven|forty.?four/i.test(said)
        askExpect = { overlapped: askProbe.overlapped, answeredAtMinute: askProbe.result ? Number(((askProbe.result - t0) / 60000).toFixed(1)) : null, spoken: heard }
        probes.push({ name: "when-idle-across-rotation", minute: Number(((Date.now() - t0) / 60000).toFixed(1)), pass: heard, said: said.trim().slice(-160), ...askExpect })
        note(`when-idle-across-rotation: ${heard ? "pass" : "FAIL"} ${JSON.stringify(askExpect)}`)
        continue
      }
    }
    // A tool call made right as a rotation begins.
    if (!blockDone && rotStarts.length >= 2 && now - rotStarts[rotStarts.length - 1] < 4_000 && !nearMark) {
      blockDone = true
      blockProbeOn = true
      const r = await probe("tool-during-rotation (read_file)", clips.tool, /phonic|voice|plugin|opencode/i, 15_000)
      blockProbeOn = false
      const w = toolWindows[toolWindows.length - 1]
      r.rotationDuringTool = w ? w.rotationDuring : false
      probes[probes.length - 1].rotationDuringTool = r.rotationDuringTool
      note(`tool-during-rotation: rotation overlapped the tool: ${r.rotationDuringTool}`)
    }
  }
  handle.end()
  console.log = original
  globalThis.WebSocket = BaseSocket
  const num = (re) => logs.map((l) => (l.text.match(re) || [])[1]).filter(Boolean).map(Number)
  const pct = (list, p) => {
    if (list.length === 0) return null
    const sorted = [...list].sort((a, b) => a - b)
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))]
  }
  const firstAudio = num(/time to first audio (\d+) ms/)
  const rejoinMs = num(/rejoin done in (\d+) ms/)
  const goAways = logs.filter((l) => /goAway received/.test(l.text)).length
  const closeRejoins = logs.filter((l) => /rejoin start/.test(l.text)).length
  const report = {
    at: new Date().toISOString(),
    minutes,
    rotations: goAways + closeRejoins,
    goAwayRotations: goAways,
    closeRejoins,
    closes: logs.filter((l) => /socket closed/.test(l.text)).map((l) => l.text.replace(/^\[phonic-voice\] gemini /, "")),
    latencyMs: { firstAudioP50: pct(firstAudio, 0.5), firstAudioP90: pct(firstAudio, 0.9), firstAudioSamples: firstAudio.length, rejoinP50: pct(rejoinMs, 0.5), rejoinP90: pct(rejoinMs, 0.9), rejoinMax: rejoinMs.length ? Math.max(...rejoinMs) : null, rejoinSamples: rejoinMs.length },
    probes,
    toolWindows,
    duplicateToolCalls: toolIds.length - new Set(toolIds).size,
    notRun: [!askDone && "when-idle-across-rotation", !blockDone && "tool-during-rotation"].filter(Boolean),
  }
  const gating = probes.filter((p) => p.name !== "barge-in")
  report.pass = report.rotations >= Math.floor(minutes / 15) && gating.every((p) => p.pass) && report.duplicateToolCalls === 0 && report.notRun.length === 0
  fs.writeFileSync(out, JSON.stringify(report, null, 1))
  console.log(JSON.stringify(report, null, 1))
  console.log(report.pass ? "\nD8 PASS" : "\nD8 FAIL", "->", out)
  process.exit(report.pass ? 0 : 1)
})().catch((error) => {
  console.log("soak error:", error && error.message ? error.message : error)
  process.exit(1)
})
