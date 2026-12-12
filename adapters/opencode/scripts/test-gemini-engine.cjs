/**
 * Unit tests for the Gemini engine and its tuning (phase 2 of the parity job).
 * Offline: the real gemini.ts and gemini-tuning.ts against a fake socket.
 * Run with: node scripts/test-gemini-engine.cjs
 */
const { load, realTools, installFakeSocket, tick, check, assert, finish } = require("./lib-gemini-test.cjs")

;(async () => {
  const mods = await load(["src/voice/gemini.ts", "src/gui/gemini-tuning.ts"])
  const gemini = mods.gemini
  const tuning = mods["gemini-tuning"]
  const tools = realTools()
  console.log = ((original) => (...parts) => {
    if (typeof parts[0] === "string" && parts[0].startsWith("[phonic-voice]")) return
    original(...parts)
  })(console.log)

  function start(extra = {}, onTool = async () => ({ ok: true })) {
    const Socket = installFakeSocket()
    const events = []
    const handle = gemini.startGemini({
      token: "t1",
      refreshToken: async () => "t2",
      systemPrompt: "SYSTEM",
      tools,
      thinking: "minimal",
      handlers: { onAudio() {}, onEvent: (event) => events.push(event), onTool },
      ...extra,
    })
    const socket = () => Socket.instances[Socket.instances.length - 1]
    socket().open()
    return { handle, Socket, socket, events }
  }
  const live = (s) => s.receive({ setupComplete: {} })
  const narration = (s) =>
    s.messages("clientContent").filter((m) => JSON.stringify(m).includes("[App narration"))

  await check("turn-taking defaults to patient (LOW, 900 ms); snappy is selectable", () => {
    const a = start()
    const setupA = a.socket().messages("setup")[0].setup
    a.handle.end()
    const b = start({ turnTaking: "snappy" })
    const setupB = b.socket().messages("setup")[0].setup
    b.handle.end()
    const da = setupA.realtimeInputConfig.automaticActivityDetection
    const db = setupB.realtimeInputConfig.automaticActivityDetection
    assert(da.endOfSpeechSensitivity === "END_SENSITIVITY_LOW" && da.silenceDurationMs === 900, JSON.stringify(da))
    assert(db.endOfSpeechSensitivity === "END_SENSITIVITY_HIGH" && db.silenceDurationMs === 350, JSON.stringify(db))
  })

  await check("a fresh call greets once, as narration", async () => {
    const c = start({ greeting: "Voice connected. What are we working on?" })
    live(c.socket())
    live(c.socket())
    const said = narration(c.socket())
    c.handle.end()
    assert(said.length === 1, `greeted ${said.length} times`)
    assert(JSON.stringify(said[0]).includes("Voice connected. What are we working on?"), "wrong greeting")
  })

  await check("a resumed call does not greet", () => {
    const c = start({ greeting: "hello", resumeHandle: "h1" })
    live(c.socket())
    const said = narration(c.socket())
    c.handle.end()
    assert(said.length === 0, "greeted on resume")
  })

  await check("announce is narration; say stays the developer's own words", () => {
    const c = start()
    live(c.socket())
    assert(c.handle.announce("Still working on it.") === true, "announce refused while idle")
    c.handle.say("open the readme")
    const all = c.socket().messages("clientContent")
    c.handle.end()
    assert(JSON.stringify(all[0]).includes('Say exactly this, word for word, then stop: \\"Still working on it.\\"'), "no narration wrapper")
    const typed = all[1].clientContent.turns[0].parts[0].text
    assert(typed === "open the readme", "typed text altered: " + typed)
  })

  await check("announce waits (not dropped) while the model speaks or a blocking tool runs", async () => {
    let release
    const c = start({}, (call) => (call.name === "read_file" ? new Promise((r) => (release = r)) : Promise.resolve({ ok: true })))
    const s = c.socket()
    live(s)
    s.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "AAAA" } }] } } })
    assert(c.handle.announce("one") === true, "not queued over a reply")
    assert(narration(s).length === 0, "spoke over a reply")
    s.receive({ serverContent: { turnComplete: true } })
    assert(narration(s).length === 1 && JSON.stringify(narration(s)[0]).includes("one"), "not spoken at turn end")
    s.receive({ toolCall: { functionCalls: [{ id: "r1", name: "read_file", args: {} }] } })
    await tick(5)
    c.handle.announce("two")
    assert(narration(s).length === 1, "spoke during a blocking tool")
    release({ text: "done" })
    await tick(5)
    s.receive({ serverContent: { turnComplete: true } })
    assert(narration(s).length === 2, "not spoken after the tool's turn")
    c.handle.end()
  })

  await check("note and announce wait while the caller is still talking (fix 5)", () => {
    const c = start()
    const s = c.socket()
    live(s)
    s.receive({ serverContent: { inputTranscription: { text: "so I was thinking, um" } } })
    c.handle.note("The job finished.")
    c.handle.announce("Tests passed.")
    const during = s.messages("clientContent").length
    s.receive({ serverContent: { turnComplete: true } })
    const after = s.messages("clientContent").map((m) => JSON.stringify(m))
    c.handle.end()
    assert(during === 0, `sent ${during} message(s) while the caller talked`)
    assert(after.some((m) => m.includes("The job finished.")) && after.some((m) => m.includes("Tests passed.")), "not sent at turn end")
  })

  await check("greets once on the first successful setup after a pre-setup drop, never on rejoin (fix 2)", async () => {
    const c = start({ greeting: "Voice connected." })
    c.socket().serverClose(1011, "internal error")
    await tick(800)
    const second = c.socket()
    second.open()
    live(second)
    const greetedSecond = narration(second).length
    second.receive({ sessionResumptionUpdate: { newHandle: "H2" } })
    second.serverClose(1011, "internal error")
    await tick(800)
    const third = c.socket()
    third.open()
    live(third)
    const greetedThird = narration(third).length
    c.handle.end()
    assert(c.Socket.instances.length === 3, `sockets ${c.Socket.instances.length}`)
    assert(greetedSecond === 1, `greeted ${greetedSecond} times on the first live session`)
    assert(greetedThird === 0, "greeted again on a rejoin")
  })

  await check("goAway overlapping a close: one reconnect, old socket closed (fix 3)", async () => {
    const c = start({ recap: () => "x" })
    const first = c.socket()
    live(first)
    first.receive({ sessionResumptionUpdate: { newHandle: "H1" } })
    first.receive({ goAway: { timeLeft: "5s" } })
    first.serverClose(1011, "internal error") // before the rotation's token arrives
    await tick(900)
    const afterOverlap = c.Socket.instances.length
    // A goAway rotation whose new socket is already up: the old one is closed on setup.
    const second = c.socket()
    second.open()
    live(second)
    second.receive({ goAway: { timeLeft: "5s" } })
    await tick(5)
    const third = c.socket()
    third.open()
    live(third)
    second.serverClose(1000, "")
    await tick(900)
    const total = c.Socket.instances.length
    c.handle.end()
    assert(afterOverlap === 2, `overlap opened ${afterOverlap - 1} sockets`)
    assert(second.closed && second.closed.reason === "rotated", "retired socket not closed")
    assert(total === 3, `a retired socket's close dialed again (${total} sockets)`)
  })

  await check("a cancelled result already held for a rotation is not replayed (fix 4)", async () => {
    let release
    const c = start({ recap: () => "x" }, () => new Promise((r) => (release = r)))
    const first = c.socket()
    live(first)
    first.receive({ sessionResumptionUpdate: { newHandle: "H1" } })
    first.receive({ toolCall: { functionCalls: [{ id: "k1", name: "run_command", args: {} }] } })
    await tick(5)
    first.receive({ goAway: { timeLeft: "5s" } })
    await tick(5)
    release({ out: "ok" })
    await tick(5)
    first.receive({ toolCallCancellation: { ids: ["k1"] } })
    const second = c.socket()
    second.open()
    live(second)
    const replays = second.messages("clientContent").filter((m) => JSON.stringify(m).includes("run_command"))
    const direct = [first, second].flatMap((s) => s.messages("toolResponse"))
    c.handle.end()
    assert(replays.length === 0 && direct.length === 0, `cancelled result delivered ${replays.length}+${direct.length}`)
  })

  await check("spawn_task's WHEN_IDLE result survives a drop and a cancellation (fix 1)", async () => {
    const c = start({ recap: () => "x" }, async (call) => ({ job: call.id }))
    const first = c.socket()
    live(first)
    first.receive({ sessionResumptionUpdate: { newHandle: "H1" } })
    first.receive({ toolCall: { functionCalls: [{ id: "j1", name: "spawn_task", args: {} }] } })
    await tick(5)
    const sent = first.messages("toolResponse")
    first.serverClose(1011, "internal error") // dropped before the model took it in
    await tick(800)
    const second = c.socket()
    second.open()
    live(second)
    const replayed = second.messages("clientContent").filter((m) => JSON.stringify(m).includes("spawn_task result you were sent"))
    // A spawn_task the server cancels after it ran still reaches the model as context.
    let release
    const d = start({}, () => new Promise((r) => (release = r)))
    const s = d.socket()
    live(s)
    s.receive({ toolCall: { functionCalls: [{ id: "j2", name: "spawn_task", args: {} }] } })
    await tick(5)
    s.receive({ toolCallCancellation: { ids: ["j2"] } })
    release({ job: "render" })
    await tick(5)
    s.receive({ serverContent: { turnComplete: true } })
    const kept = s.messages("clientContent").filter((m) => JSON.stringify(m).includes("render"))
    c.handle.end()
    d.handle.end()
    assert(sent.length === 1 && sent[0].toolResponse.functionResponses[0].response.scheduling === "WHEN_IDLE", "not sent WHEN_IDLE")
    assert(replayed.length === 1, `replayed ${replayed.length} times after the drop`)
    assert(replayed[0].clientContent.turnComplete === false, "re-sent as a user turn, not context")
    assert(kept.length === 1, "cancelled spawn_task result lost")
  })

  await check("a quota close on a resumed call stops clearly and keeps the handle (fix 6)", async () => {
    const c = start({ resumeHandle: "H9" })
    c.socket().serverClose(1011, "RESOURCE_EXHAUSTED: You exceeded your current quota")
    await tick(800)
    const failure = c.events.find((e) => e.type === "failure")
    const sockets = c.Socket.instances.length
    const kept = c.handle.resumeHandle()
    c.handle.end()
    assert(sockets === 1, `redialed ${sockets - 1} times`)
    assert(failure && /quota/i.test(failure.failure.message), JSON.stringify(failure))
    assert(kept === "H9", "resumption handle thrown away")
  })

  await check("local barge-in interrupts Gemini and drops the rest of the reply (fix 7)", () => {
    const heard = []
    const c = start({ handlers: { onAudio: (a) => heard.push(a), onEvent() {}, onTool: async () => ({}) } })
    const s = c.socket()
    live(s)
    s.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "OLD1" } }] } } })
    assert(c.handle.bargeIn() === true, "barge-in refused during a reply")
    const told = s.messages("clientContent").filter((m) => JSON.stringify(m).includes("started talking over you"))
    s.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "OLD2" } }] } } })
    s.receive({ serverContent: { outputTranscription: { text: "and also" } } })
    const second = c.handle.bargeIn()
    s.receive({ serverContent: { turnComplete: true } })
    s.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "NEW1" } }] } } })
    c.handle.end()
    assert(told.length === 1 && told[0].clientContent.turnComplete === false, "Gemini not told, or asked to reply")
    assert(!heard.includes("OLD2"), "the interrupted reply kept playing")
    assert(second === false, "the same reply triggered barge-in twice")
    assert(heard.includes("NEW1"), "the next reply was dropped")
  })

  await check("round 3 fix 1: a repeated tool-call id runs once and answers once", async () => {
    let runs = 0
    const c = start({}, async () => {
      runs += 1
      return { ok: true }
    })
    const s = c.socket()
    live(s)
    s.receive({ toolCall: { functionCalls: [{ id: "d1", name: "read_file", args: {} }] } })
    s.receive({ toolCall: { functionCalls: [{ id: "d1", name: "read_file", args: {} }] } })
    await tick(10)
    s.receive({ toolCall: { functionCalls: [{ id: "d1", name: "read_file", args: {} }] } })
    await tick(10)
    const answers = s.messages("toolResponse").length
    c.handle.end()
    assert(runs === 1, `handler ran ${runs} times`)
    assert(answers === 1, `answered ${answers} times`)
  })

  await check("round 3 fix 2: an acknowledged WHEN_IDLE result is not re-sent after a drop", async () => {
    const c = start({ recap: () => "x" }, async () => ({ job: "render" }))
    const first = c.socket()
    live(first)
    first.receive({ sessionResumptionUpdate: { newHandle: "H1" } })
    first.receive({ toolCall: { functionCalls: [{ id: "w1", name: "spawn_task", args: {} }] } })
    await tick(5)
    // The model starts talking about it: it has the result.
    first.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "AAAA" } }] } } })
    first.serverClose(1011, "internal error")
    await tick(800)
    const second = c.socket()
    second.open()
    live(second)
    const again = second.messages("clientContent").filter((m) => JSON.stringify(m).includes("render"))
    const asUserTurn = second.messages("clientContent").filter((m) => JSON.stringify(m).includes("render") && m.clientContent.turnComplete === true)
    c.handle.end()
    assert(again.length === 0, `acknowledged result re-sent ${again.length} time(s)`)
    assert(asUserTurn.length === 0, "re-sent as a user turn")
  })

  await check("round 3 fix 3: notes and narration wait while a tool is in flight", async () => {
    let release
    const c = start({}, () => new Promise((r) => (release = r)))
    const s = c.socket()
    live(s)
    s.receive({ toolCall: { functionCalls: [{ id: "n1", name: "read_file", args: {} }] } })
    await tick(5)
    c.handle.note("The job finished.")
    c.handle.announce("Tests passed.")
    const during = s.messages("clientContent").length
    release({ text: "ok" })
    await tick(5)
    const afterResult = s.messages("clientContent").length
    s.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "AAAA" } }] } } })
    s.receive({ serverContent: { turnComplete: true } })
    const after = s.messages("clientContent").map((m) => JSON.stringify(m))
    c.handle.end()
    assert(during === 0, `sent ${during} message(s) while the tool ran`)
    assert(afterResult === 0, "sent before the model answered the tool")
    assert(after.some((m) => m.includes("The job finished.")) && after.some((m) => m.includes("Tests passed.")), "not sent at turn end")
  })

  await check("round 3 fix 3: the 25 s progress ticker does not run on Gemini (source)", () => {
    const src = require("fs").readFileSync(require("path").join(__dirname, "..", "src", "gui", "state.ts"), "utf8")
    const at = src.indexOf("> 25_000")
    const line = src.slice(src.lastIndexOf("\n", at), at)
    assert(/engineUsed !== "gemini"/.test(line), "ticker is not gated off Gemini: " + line.trim())
  })

  await check("round 3 fix 4: no time-based replay of an interrupted reply", async () => {
    const heard = []
    const c = start({ handlers: { onAudio: (a) => heard.push(a), onEvent() {}, onTool: async () => ({}) } })
    const s = c.socket()
    live(s)
    s.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "OLD1" } }] } } })
    const firstReply = c.handle.replyId()
    c.handle.bargeIn()
    await tick(10_300)
    s.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "OLD2" } }] } } })
    const again = c.handle.bargeIn()
    s.receive({ serverContent: { interrupted: true } })
    s.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "NEW1" } }] } } })
    const nextReply = c.handle.replyId()
    c.handle.end()
    assert(!heard.includes("OLD2"), "the interrupted reply played again after 10 s")
    assert(again === false, "barge-in fired twice on the same reply")
    assert(heard.includes("NEW1") && nextReply !== firstReply, "the next reply was not a new reply")
  })

  await check("round 3 fix 4: latch survives quiet frames; echo guard survives a zero reading", () => {
    const b = tuning.createBargeIn()
    let fired = 0
    const feed = (n, level, playing, playback, reply) => {
      for (let i = 0; i < n; i += 1) if (b.update(level, 0.01, playing, playback, reply)) fired += 1
    }
    feed(30, 0.2, true, 0, 1)
    feed(1, 0, false, 0, 1) // one quiet frame inside the same reply
    feed(40, 0.2, true, 0, 1)
    assert(fired === 1, `fired ${fired} times in one reply`)
    const e = tuning.createBargeIn()
    let echo = 0
    for (let i = 0; i < 20; i += 1) e.update(0.01, 0.01, true, 0.5, 1)
    for (let i = 0; i < 12; i += 1) if (e.update(0.25, 0.01, true, i % 2 ? 0 : 0.5, 1)) echo += 1
    assert(echo === 0, "echo guard dropped out on zero playback readings")
  })

  await check("round 3 fix 5: an auth close on a resumed call is terminal and keeps the handle", async () => {
    const c = start({ resumeHandle: "H7" })
    c.socket().serverClose(1008, "Permission denied: API key not valid")
    await tick(800)
    const failure = c.events.find((e) => e.type === "failure")
    const sockets = c.Socket.instances.length
    const kept = c.handle.resumeHandle()
    c.handle.end()
    assert(sockets === 1, `redialed ${sockets - 1} times`)
    assert(failure && failure.failure.kind === "gemini_auth" && /refused/.test(failure.failure.message), JSON.stringify(failure))
    assert(kept === "H7", "handle dropped")
  })

  await check("round 3 fix 6: fallback needs a Phonic key and credit, else Gemini retries once", () => {
    const plan = (over) => tuning.geminiFailurePlan({ kind: "connection_closed", fallbackOn: true, alreadyOnFallback: false, retriedGemini: false, phonicKey: true, outOfCreditSince: undefined, ...over })
    assert(plan({}) === "phonic", "usable fallback not used")
    assert(plan({ phonicKey: false }) === "retry-gemini", "fell back with no Phonic key")
    assert(plan({ outOfCreditSince: Date.now() }) === "retry-gemini", "ended instead of retrying Gemini when out of credit")
    assert(plan({ phonicKey: false, retriedGemini: true }) === "end", "retried Gemini twice")
    assert(plan({ fallbackOn: false }) === "retry-gemini", "no retry when the fallback is off")
    assert(plan({ fallbackOn: false, kind: "gemini_quota" }) === "end", "retried a quota failure")
    const src = require("fs").readFileSync(require("path").join(__dirname, "..", "src", "gui", "state.ts"), "utf8")
    assert(/geminiFallbackReady/.test(src) && /phonicKey: geminiPhonicKey/.test(src), "state.ts does not use the key check")
  })

  await check("round 3 fix 7: the rejoin recap is built fresh (async) at each rejoin", async () => {
    let n = 0
    const c = start({
      recap: async () => {
        n += 1
        return `state v${n}`
      },
    })
    const first = c.socket()
    live(first)
    first.receive({ sessionResumptionUpdate: { newHandle: "H1" } })
    first.serverClose(1011, "internal error")
    await tick(800)
    const second = c.socket()
    second.open()
    live(second)
    await tick(5)
    second.serverClose(1011, "internal error")
    await tick(800)
    const third = c.socket()
    third.open()
    live(third)
    await tick(5)
    const r2 = second.messages("clientContent").map((m) => JSON.stringify(m)).join(" ")
    const r3 = third.messages("clientContent").map((m) => JSON.stringify(m)).join(" ")
    c.handle.end()
    assert(r2.includes("state v1") && r3.includes("state v2"), `recaps: ${r2.slice(0, 120)} | ${r3.slice(0, 120)}`)
    const src = require("fs").readFileSync(require("path").join(__dirname, "..", "src", "gui", "state.ts"), "utf8")
    const at = src.indexOf("recap: async () =>")
    assert(at > 0 && src.slice(at, at + 600).includes("rpc.callState"), "state.ts recap does not re-read the call-state file")
  })

  await check("round 4 fix 1: a WHEN_IDLE result sent mid-reply survives more audio and a drop, replayed once as context", async () => {
    const c = start({ recap: () => "x" }, async () => ({ job: "render" }))
    const first = c.socket()
    live(first)
    first.receive({ sessionResumptionUpdate: { newHandle: "H1" } })
    first.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "A1" } }] } } })
    first.receive({ toolCall: { functionCalls: [{ id: "m1", name: "spawn_task", args: {} }] } })
    await tick(5)
    first.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "A2" } }] } } })
    first.serverClose(1011, "internal error")
    await tick(800)
    const second = c.socket()
    second.open()
    live(second)
    const replays = second.messages("clientContent").filter((m) => JSON.stringify(m).includes("render"))
    c.handle.end()
    assert(replays.length === 1, `replayed ${replays.length} times`)
    assert(replays[0].clientContent.turnComplete === false, "replayed as a user turn")
  })

  await check("round 4 fix 1: ...but is cleared once that reply ends, or a later reply starts", async () => {
    for (const ender of [{ serverContent: { turnComplete: true } }, { serverContent: { interrupted: true } }, null]) {
      const c = start({ recap: () => "x" }, async () => ({ job: "render" }))
      const first = c.socket()
      live(first)
      first.receive({ sessionResumptionUpdate: { newHandle: "H1" } })
      first.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "A1" } }] } } })
      first.receive({ toolCall: { functionCalls: [{ id: "m1", name: "spawn_task", args: {} }] } })
      await tick(5)
      if (ender) first.receive(ender)
      else {
        first.receive({ serverContent: { generationComplete: true } })
        first.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "B1" } }] } } })
      }
      first.serverClose(1011, "internal error")
      await tick(800)
      const second = c.socket()
      second.open()
      live(second)
      const replays = second.messages("clientContent").filter((m) => JSON.stringify(m).includes("render"))
      c.handle.end()
      assert(replays.length === 0, `re-sent after the reply ended (${JSON.stringify(ender)})`)
    }
  })

  await check("round 4 fix 2: the message that ends a barged-in reply plays no audio and leaves replyId alone", () => {
    const heard = []
    const c = start({ handlers: { onAudio: (a) => heard.push(a), onEvent() {}, onTool: async () => ({}) } })
    const s = c.socket()
    live(s)
    s.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "OLD1" } }] } } })
    const id = c.handle.replyId()
    c.handle.bargeIn()
    s.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "TAIL" } }] }, turnComplete: true } })
    const after = c.handle.replyId()
    s.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "NEXT" } }] } } })
    const next = c.handle.replyId()
    c.handle.end()
    assert(!heard.includes("TAIL"), "the ending message still played its audio")
    assert(after === id, `replyId moved from ${id} to ${after}`)
    assert(heard.includes("NEXT") && next === id + 1, "the next reply did not start cleanly")
    const d = start({ handlers: { onAudio: (a) => heard.push("d:" + a), onEvent() {}, onTool: async () => ({}) } })
    const t = d.socket()
    live(t)
    t.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "O" } }] } } })
    d.handle.bargeIn()
    t.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "TAIL2" } }] }, interrupted: true } })
    d.handle.end()
    assert(!heard.includes("d:TAIL2"), "an interrupted message still played its audio")
  })

  await check("round 4 fix 2: a tool call between two audio chunks does not make a new reply", async () => {
    const c = start()
    const s = c.socket()
    live(s)
    s.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "A1" } }] } } })
    const id = c.handle.replyId()
    s.receive({ toolCall: { functionCalls: [{ id: "z1", name: "read_file", args: {} }] } })
    await tick(5)
    s.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "A2" } }] } } })
    const after = c.handle.replyId()
    c.handle.end()
    assert(after === id, `replyId moved from ${id} to ${after}`)
  })

  await check("round 4 fix 3: an unknown Phonic key never plans a fallback", () => {
    const plan = (over) => tuning.geminiFailurePlan({ kind: "connection_closed", fallbackOn: true, alreadyOnFallback: false, retriedGemini: false, phonicKey: undefined, outOfCreditSince: undefined, ...over })
    assert(plan({}) === "retry-gemini", "unknown key: " + plan({}))
    assert(plan({ kind: "gemini_auth" }) === "end", "auth close with an unknown key: " + plan({ kind: "gemini_auth" }))
    assert(plan({ phonicKey: true }) === "phonic", "known key not used")
    assert(plan({ phonicKey: false }) === "retry-gemini", "no key")
    const src = require("fs").readFileSync(require("path").join(__dirname, "..", "src", "gui", "state.ts"), "utf8")
    assert(/geminiPhonicKey = undefined\n\s*geminiKeyCheck = undefined/.test(src), "key knowledge is not reset only on a fresh call")
    assert(/geminiKeyCheck === undefined\) \{\s*\n?\s*geminiKeyCheck = rpc/.test(src), "the check is repeated on a retry")
    assert(/setTimeout\(resolve, 2_000\)/.test(src) && /handleEvent\(event\)/.test(src), "a failure does not wait up to 2 s for the key check")
    assert(/engineUsed === "phonic" && !switchedToPhonic && isPhonicCreditFailure/.test(src), "a Phonic 4013 on a Phonic call is not remembered")
  })

  await check("context notes wait for the end of a reply", () => {
    const c = start()
    const s = c.socket()
    live(s)
    s.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "AAAA" } }] } } })
    c.handle.note("The job finished.")
    const before = s.messages("clientContent").length
    s.receive({ serverContent: { turnComplete: true } })
    const after = s.messages("clientContent")
    c.handle.end()
    assert(before === 0, "note sent mid-reply")
    assert(after.length === 1 && JSON.stringify(after[0]).includes("The job finished."), "note not flushed")
  })

  await check("a hung tool answers with Phonic's timeout words", async () => {
    const quick = [{ type: "custom_websocket", execution_mode: "sync", tool_call_output_timeout_ms: 1000,
      tool_schema: { type: "function", function: { name: "hang", description: "d", parameters: { type: "object", properties: {} } } } }]
    const c = start({ tools: quick }, () => new Promise(() => {}))
    const s = c.socket()
    live(s)
    s.receive({ toolCall: { functionCalls: [{ id: "h1", name: "hang", args: {} }] } })
    await tick(1200)
    const r = s.messages("toolResponse")
    c.handle.end()
    assert(r.length === 1, "no response after the timeout")
    assert(r[0].toolResponse.functionResponses[0].response.result === "That took too long. Tell the user to try again.", "wrong timeout text")
  })

  await check("a throwing tool answers with Phonic's failure words", async () => {
    const c = start({}, async () => {
      throw new Error("boom")
    })
    const s = c.socket()
    live(s)
    s.receive({ toolCall: { functionCalls: [{ id: "e1", name: "read_file", args: {} }] } })
    await tick(10)
    const r = s.messages("toolResponse")
    c.handle.end()
    assert(r[0].toolResponse.functionResponses[0].response.result === "The tool failed. Tell the user it did not work.", "wrong error text")
  })

  await check("a cancelled tool's result is not sent", async () => {
    let release
    const c = start({}, () => new Promise((r) => (release = r)))
    const s = c.socket()
    live(s)
    s.receive({ toolCall: { functionCalls: [{ id: "c1", name: "run_command", args: {} }] } })
    await tick(5)
    s.receive({ toolCallCancellation: { ids: ["c1"] } })
    release({ ok: true })
    await tick(10)
    const r = s.messages("toolResponse")
    c.handle.end()
    assert(r.length === 0, "cancelled result was sent")
  })

  await check("blocking results close the audio turn; background ones do not", async () => {
    const c = start()
    const s = c.socket()
    live(s)
    s.receive({ toolCall: { functionCalls: [{ id: "b1", name: "read_file", args: {} }] } })
    await tick(10)
    const ends1 = s.messages("realtimeInput").filter((m) => m.realtimeInput.audioStreamEnd).length
    s.receive({ toolCall: { functionCalls: [{ id: "n1", name: "ask_opencode", args: { text: "q" } }] } })
    await tick(10)
    const ends2 = s.messages("realtimeInput").filter((m) => m.realtimeInput.audioStreamEnd).length
    c.handle.end()
    assert(ends1 === 1, `blocking: ${ends1} audioStreamEnd`)
    assert(ends2 === 1, "background result sent an audioStreamEnd")
  })

  await check("a result finished during a goAway rotation is delivered exactly once", async () => {
    let release
    const c = start({ recap: () => "Developer: hi" }, () => new Promise((r) => (release = r)))
    const first = c.socket()
    live(first)
    first.receive({ sessionResumptionUpdate: { newHandle: "H1" } })
    first.receive({ toolCall: { functionCalls: [{ id: "g1", name: "run_command", args: {} }] } })
    await tick(5)
    first.receive({ goAway: { timeLeft: "10s" } })
    await tick(5)
    release({ out: "ok" })
    await tick(5)
    const second = c.Socket.instances[c.Socket.instances.length - 1]
    assert(second !== first, "no new socket on goAway")
    second.open()
    assert(second.messages("setup")[0].setup.sessionResumption.handle === "H1", "handle not resumed")
    live(second)
    live(second)
    const replays = second.messages("clientContent").filter((m) => JSON.stringify(m).includes("run_command tool finished"))
    const direct = [first, second].flatMap((s) => s.messages("toolResponse"))
    c.handle.end()
    assert(replays.length + direct.length === 1, `delivered ${replays.length} + ${direct.length} times`)
  })

  await check("a rejected key fails at once with Gemini wording, no rejoin loop", async () => {
    const c = start()
    c.socket().serverClose(1008, "API key not valid")
    await tick(800)
    const failure = c.events.find((e) => e.type === "failure")
    const sockets = c.Socket.instances.length
    c.handle.end()
    assert(failure && /Gemini refused the session token/.test(failure.failure.message), JSON.stringify(failure))
    assert(sockets === 1, `rejoined ${sockets - 1} times`)
  })

  await check("a rejected resumption handle retries once as a fresh session", async () => {
    const c = start({ resumeHandle: "stale" })
    c.socket().serverClose(1007, "invalid argument")
    await tick(800)
    const next = c.Socket.instances[c.Socket.instances.length - 1]
    next.open()
    const setup = next.messages("setup")[0].setup
    c.handle.end()
    assert(c.Socket.instances.length === 2, "did not retry")
    assert(!setup.sessionResumption.handle && setup.systemInstruction, "retry still used the stale handle")
  })

  await check("a 1011 drop still rejoins", async () => {
    const c = start()
    live(c.socket())
    c.socket().serverClose(1011, "The service is currently unavailable")
    await tick(800)
    const count = c.Socket.instances.length
    c.handle.end()
    assert(count === 2, "no rejoin after 1011")
  })

  await check("recap: open jobs, state file head, newest turns, 3,000-char cap", () => {
    const turns = Array.from({ length: 60 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: `turn ${i} ` + "x".repeat(250) }))
    const recap = tuning.geminiRecap({ turns, stateFile: "STATE " + "s".repeat(3000), jobs: ["render wave"], askRunning: true })
    assert(recap.length <= 3000, `recap ${recap.length} chars`)
    assert(recap.includes("render wave") && recap.includes("still running"), "jobs missing")
    assert(recap.includes("STATE"), "state file missing")
    assert(recap.includes("turn 59"), "newest turn missing")
    assert(!recap.includes("turn 0 "), "oldest turn kept over newest")
  })

  await check("filler-aware backstop: patient 1.5 s, snappy 1 s, +1 s after um", () => {
    assert(tuning.endsWithFiller("so I think, um,"), "um not seen")
    assert(tuning.endsWithFiller("tapos yung"), "Taglish filler not seen")
    assert(!tuning.endsWithFiller("render the video."), "false filler")
    assert(tuning.backstopTicks(undefined, false) === 6 && tuning.backstopTicks("snappy", false) === 4, "base ticks")
    assert(tuning.backstopTicks("patient", true) === 10, "filler ticks")
  })

  await check("barge-in detector: 8 loud frames, once per reply, echo-guarded (fix 7)", () => {
    const run = (b, n, level, playing, playback = 0) => {
      let fired = 0
      for (let i = 0; i < n; i += 1) if (b.update(level, 0.01, playing, playback)) fired += 1
      return fired
    }
    const b = tuning.createBargeIn()
    assert(run(b, 15, 0.2, true) === 0, "fired during the echo-canceller warm-up")
    assert(run(b, 40, 0.2, true) === 1, "did not fire exactly once in a long reply")
    const next = (n, level, playing, playback = 0, reply = 2) => {
      let fired = 0
      for (let i = 0; i < n; i += 1) if (b.update(level, 0.01, playing, playback, reply)) fired += 1
      return fired
    }
    assert(next(40, 0.2, true) === 1, "did not re-arm for the next reply")
    assert(run(tuning.createBargeIn(), 60, 0.2, false) === 0, "fired while not playing")
    assert(run(tuning.createBargeIn(), 60, 0.03, true) === 0, "fired on room noise")
    assert(run(tuning.createBargeIn(), 60, 0.2, true, 0.5) === 0, "fired on speaker echo")
    assert(run(tuning.createBargeIn(), 60, 0.45, true, 0.5) === 1, "missed a real voice over loud playback")
  })

  await check("fallback health: a Phonic 4013 is a credit failure and is remembered 12 h", () => {
    const mem = new Map()
    const store = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) }
    assert(tuning.isCreditFailure("connection_closed The voice connection closed (4013)."), "4013 not seen")
    assert(tuning.isCreditFailure("rejected Ask the workspace owner to add a payment method."), "payment not seen")
    assert(!tuning.isCreditFailure("connection_closed The voice connection closed (1006)."), "1006 taken as credit")
    const now = 1_800_000_000_000
    tuning.markPhonicOutOfCredit(now, store)
    assert(tuning.phonicOutOfCreditSince(now + 60_000, store) === now, "not remembered")
    assert(tuning.phonicOutOfCreditSince(now + 13 * 3600_000, store) === undefined, "remembered too long")
    tuning.clearPhonicOutOfCredit(store)
    assert(tuning.phonicOutOfCreditSince(now, store) === undefined, "not cleared")
    assert(/out of credit/.test(tuning.fallbackSkippedMessage("x", now)), "skip message unclear")
  })

  await check("Gemini failure wording never blames Phonic", () => {
    const cases = [["connection_closed", "The voice connection closed (1006)."], ["gemini_error", "quota exceeded"], ["auth", "401"], ["x", ""]]
    for (const [kind, message] of cases) {
      const text = tuning.describeGeminiFailure(kind, message)
      assert(!/phonic/i.test(text), `"${text}" mentions Phonic`)
    }
  })

  await check("Gemini persona (r3 port) covers brevity, no filler before tools, no guessing, honesty, results, Taglish, narration; push-to-talk swaps one line", () => {
    const p = tuning.GEMINI_PERSONA
    for (const word of ["short", "no filler", "result is back", "Be honest about what you can perceive", "[App result]", "Taglish", "[App narration]", "Let him finish"]) assert(p.includes(word), "persona lacks " + word)
    assert(!/say a two-to-four word filler/.test(p), "old filler rule still in the persona")
    const ptt = tuning.geminiPersona({ pushToTalk: true })
    assert(ptt.includes("He uses push-to-talk") && !ptt.includes("Let him finish"), "push-to-talk persona line")
    for (const tool of tools) {
      const name = "tool_schema" in tool ? tool.tool_schema.function.name : tool.name
      assert(p.includes(name), "capability map lacks " + name)
    }
    assert(tuning.GEMINI_PERSONA_LEGACY.includes("say a two-to-four word filler"), "legacy persona kept for rollback")
  })

  finish("gemini engine")
})()
