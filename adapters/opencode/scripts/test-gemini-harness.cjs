/**
 * D7 — LIVE engine harness: speech in, a tool, speech out, on the real
 * gemini.ts and the real 31-tool list. Costs a few cents on the Google key.
 *
 *   node scripts/test-gemini-harness.cjs            dry run: build + prerequisites only
 *   node scripts/test-gemini-harness.cjs --live     real call (needs approval for the spend)
 *   [--out report.json]
 *
 * Pass conditions per clip: the expected tool is called with sensible args; no
 * reply audio arrives between a BLOCKING tool call and its result; the spoken
 * reply refers to the result; and an announcement is spoken, not answered.
 */
const fs = require("fs")
const path = require("path")
const { load, realTools, root } = require("./lib-gemini-test.cjs")
const live = require("./lib-gemini-live.cjs")

const args = process.argv.slice(2)
const isLive = args.includes("--live")
const out = args.includes("--out") ? args[args.indexOf("--out") + 1] : path.join(root, "gemini-harness-report.json")

;(async () => {
  const { gemini } = await load(["src/voice/gemini.ts"])
  const tools = realTools()
  const pre = live.prerequisites()
  console.log("bundle: ok, tools:", tools.length)
  console.log("prerequisites:", JSON.stringify(pre))
  if (!isLive) {
    const ready = pre.node22WebSocket && pre.ffmpeg && pre.windowsSpeech && pre.googleKeyFound
    console.log(ready ? "\ndry run ok: ready for --live" : "\ndry run: NOT ready for --live (see prerequisites)")
    process.exit(ready ? 0 : 1)
  }
  const key = live.readGoogleKey()
  if (!key) throw new Error("no Google key found")
  const dir = live.tmp()
  const clips = [
    { say: "Read the README file and tell me what this project is.", tool: "read_file", expect: /phonic|voice|plugin|opencode/i },
    { say: "Run git status in the project.", tool: "run_command", expect: /branch|commit|clean|changes|modified|git/i },
  ]
  const report = { at: new Date().toISOString(), clips: [] }
  for (const clip of clips) {
    const seen = { tools: [], audioDuringTool: 0, transcriptOut: "", transcriptIn: "" }
    let toolRunning = 0
    const handle = gemini.startGemini({
      token: await live.mintToken(key),
      refreshToken: () => live.mintToken(key),
      systemPrompt: "You are a voice assistant for a coding project. Use tools to answer. Keep replies short.",
      tools,
      thinking: "minimal",
      turnTaking: "patient",
      handlers: {
        onAudio: () => {
          if (toolRunning > 0) seen.audioDuringTool += 1
        },
        onEvent: (event) => {
          if (event.type === "transcript" && event.transcript.final) {
            if (event.transcript.role === "assistant") seen.transcriptOut += " " + event.transcript.text
            else seen.transcriptIn += " " + event.transcript.text
          }
        },
        onTool: async (call) => {
          seen.tools.push({ name: call.name, args: call.parameters })
          toolRunning += 1
          try {
            await new Promise((r) => setTimeout(r, 1500)) // a real tool takes time
            if (call.name === "read_file") return { text: fs.readFileSync(path.join(root, "README.md"), "utf8").slice(0, 2000) }
            if (call.name === "run_command") return { output: "On branch main\nnothing to commit, working tree clean" }
            return { error: "not available in the harness" }
          } finally {
            toolRunning -= 1
          }
        },
      },
    })
    await live.silence(handle, 3000)
    await live.stream(handle, live.speech(clip.say, dir))
    await live.silence(handle, 15000)
    const announced = handle.announce("Still working on it.")
    await live.silence(handle, 6000)
    handle.end()
    const result = {
      clip: clip.say,
      toolCalled: seen.tools.some((t) => t.name === clip.tool),
      tools: seen.tools.map((t) => t.name),
      audioChunksDuringBlockingTool: seen.audioDuringTool,
      replyMentionsResult: clip.expect.test(seen.transcriptOut),
      announcementSpoken: announced && /still working on it/i.test(seen.transcriptOut),
      heard: seen.transcriptIn.trim().slice(0, 200),
    }
    result.pass = result.toolCalled && result.audioChunksDuringBlockingTool === 0 && result.replyMentionsResult && result.announcementSpoken
    report.clips.push(result)
    console.log(JSON.stringify(result))
  }
  report.pass = report.clips.every((c) => c.pass)
  fs.writeFileSync(out, JSON.stringify(report, null, 1))
  console.log(report.pass ? "\nD7 PASS" : "\nD7 FAIL", "->", out)
  process.exit(report.pass ? 0 : 1)
})().catch((error) => {
  console.log("harness error:", error && error.message ? error.message : error)
  process.exit(1)
})
