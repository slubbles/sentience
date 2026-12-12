#!/usr/bin/env node
// Gemini r3-parity port guard. Offline. Exit 0 only if:
//  1. every Phonic/Grok/shared file the port must not touch is byte-identical to installed r3
//     (src/rpc.ts may add only the optional geminiIdleMinutes settings field and reword the geminiTurnTaking doc comment);
//  2. the built renderer bundle (dist/gui-experimental.cjs) holds no API key value;
//  3. the default engine is still Gemini (delegates to check-default-engine.cjs).
// check-grok-safety.cjs is expected to FAIL on exactly three Gemini items this port changes on purpose:
// src/voice/gemini.ts, src/gui/gemini-tuning.ts, and the gemini.startGemini({ block in state.ts.
const fs = require("fs")
const path = require("path")
const crypto = require("crypto")
const os = require("os")
const { spawnSync } = require("child_process")
const root = path.resolve(__dirname, "..")
// 2026-12-10: phonic.ts (opening line option) and gui.tsx (call-card search entry removed) were changed on purpose; pins updated.
// 2026-12-10 round 3: phonic.ts (reconnect budget for mid-call drops, 4506 resumes) changed on purpose; pin updated.
const R3 = [
  ["src/voice/grok.ts", "5fc7f881016f9d246e1b0c6c57b204e1c1791ff18f45a44d24c9359834a7c07c"],
  ["src/gui/grok-tuning.ts", "591edb06324349ce14d4ac0a2c7d5524bb88783c6932415724d808cb59f08acb"],
  ["src/gui/grok-carry.ts", "561d1693a611071aa28b3c21c66970d83ecfa05b78dd71ae1f3838393e4e2e90"],
  ["src/gui/grok-captions.ts", "ba30fb43bdc44864ed1f04e8a3d12a7ec15cbc955af3f3fa40eac9da57981e7a"],
  ["src/gui/grok-ptt.ts", "ed7edea80d1d34231f05746482136f5d88fb6a0363794ec782cfc93ffb882b32"],
  ["src/voice/phonic.ts", "2485b5545f3076125b256638340b159b23cf3ead83b8eab62cce860a47c18538"],
  ["src/voice/protocol.ts", "d9447c9f9467227e4711ac6abaeef5a0d5fbf3cb54cd30206ed746a42d2188ce"],
  ["src/voice/bridge.ts", "41047d5aa4cad240b89a522cabc49ff86e4d8dc475efe9d74d2205f89872fb0b"],
  ["src/voice/audio.ts", "4db61d91a76470325609705e8614715b090bfa45a007e9a0d3b4b1980a6afc5f"],
  ["src/gui.tsx", "09ea03ab6b5cd321886453d6fc18f3a43480ed58722d7698b40eb636beee09ec"],
  ["tests/test-grok-engine.cjs", "d4ce0b15f0f1950de1b12d815a110cbb424347bbdacf01cd7d5735a88227fdc9"],
  ["tests/test-grok-e2e.cjs", "7e1158f2fc03918cfb22758d488986b9af447cbcdd58b66161241d7e85e6d5cc"],
  ["tests/test-grok-captions.cjs", "0f68addbc3ec5e7c455bdf0c59b499deaa60088a963d0699b185bf1d03169f90"],
]
let bad = 0
// src/rpc.ts is shared. The port may add exactly one optional Gemini settings field
// (geminiIdleMinutes, so the host's RPC schema does not drop it); with that block
// removed the file must be byte-identical to r3.
{
  const rel = "src/rpc.ts"
  const want = "e922c992cbea8b1b46159220cb30c121bc5f97a322362b6d26d84dd7ae55342f"
  const added = `  /**
   * Gemini push-to-talk: hang up after this many idle minutes, redial on the next
   * press (0 = never; default 3). Separate from Grok's grokIdleMinutes.
   */
  geminiIdleMinutes?: number
`
  const addedSchema = "    geminiIdleMinutes: Schema.optionalKey(Schema.Number),\n"
  const oldComment = `   * Gemini only: "patient" (default; waits through long, um-filled turns) or
   * "snappy" (answers sooner). Reversible at any time in Settings.
`
  const newComment = `   * Gemini only: "ptt" (push-to-talk, the default, like Grok), "patient"
   * (hands-free; waits through long, um-filled turns) or "snappy" (hands-free;
   * answers sooner). Reversible at any time in Settings.
`
  const text = fs.readFileSync(path.join(root, rel), "utf8")
  const hash = (t) => crypto.createHash("sha256").update(t).digest("hex")
  const count = (t, sub) => t.split(sub).length - 1
  if (hash(text) === want) console.log("ok   unchanged " + rel)
  else if (
    count(text, added) === 1 &&
    count(text, addedSchema) === 1 &&
    count(text, newComment) === 1 &&
    hash(text.replace(added, "").replace(addedSchema, "").replace(newComment, oldComment)) === want
  )
    console.log("ok   " + rel + ": only the geminiIdleMinutes field and the geminiTurnTaking doc comment changed (rest byte-identical to r3)")
  else { console.log("FAIL " + rel + " changed beyond the geminiIdleMinutes field"); bad++ }
}
for (const [rel, want] of R3) {
  const file = path.join(root, rel)
  const got = fs.existsSync(file) ? crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") : "missing"
  if (got === want) console.log("ok   unchanged " + rel)
  else { console.log("FAIL changed " + rel); bad++ }
}
const dist = path.join(root, "dist", "gui-experimental.cjs")
if (!fs.existsSync(dist)) { console.log("FAIL no dist bundle; run vite build first"); bad++ }
else {
  const text = fs.readFileSync(dist, "utf8")
  const leaks = [/AIza[0-9A-Za-z_\-]{30,}/, /xai-[0-9A-Za-z]{30,}/]
  for (const env of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "XAI_API_KEY"]) {
    const v = process.env[env]
    if (v && v.length > 8 && text.includes(v)) { console.log("FAIL bundle contains the value of " + env); bad++ }
  }
  const hit = leaks.find((re) => re.test(text))
  if (hit) { console.log("FAIL bundle contains a key-shaped string " + hit); bad++ }
  else console.log("ok   no key in the renderer bundle")
}
// Code defaults only: a nonexistent database path skips the saved-setting lookup, so a saved
// engine of grok in the live install does not fail the port. The saved engine is reported separately.
const def = spawnSync(process.execPath, [path.join(__dirname, "check-default-engine.cjs"), path.join(os.tmpdir(), "no-such-opencode.db")], { cwd: root, encoding: "utf8" })
process.stdout.write(def.stdout || "")
if (def.status !== 0) { console.log("FAIL default engine check"); bad++ }
console.log(bad ? bad + " port safety check(s) failed" : "Gemini port safety: Phonic and Grok unchanged, no key in bundle, default engine kept")
process.exit(bad ? 1 : 0)
