/**
 * D6 — Gemini is the default engine, in the code and in the saved setting.
 * Read-only: opens OpenCode's database read-only and prints only the engine
 * fields, never the rest of the settings row.
 * Run with: node scripts/check-default-engine.cjs [path to opencode.db]
 */
const fs = require("fs")
const os = require("os")
const path = require("path")

const root = path.join(__dirname, "..")
let failures = 0
const ok = (m) => console.log("ok   " + m)
const bad = (m) => {
  failures += 1
  console.log("FAIL " + m)
}
const index = fs.readFileSync(path.join(root, "src/index.ts"), "utf8")
const state = fs.readFileSync(path.join(root, "src/gui/state.ts"), "utf8")
const gui = fs.readFileSync(path.join(root, "src/gui.tsx"), "utf8")
const settings = fs.readFileSync(path.join(root, "src/gui/settings.tsx"), "utf8")
const pttFile = path.join(root, "src/gui/grok-ptt.ts")
const ptt = fs.existsSync(pttFile) ? fs.readFileSync(pttFile, "utf8") : ""

;/DEFAULT_SETTINGS: VoiceSettings = \{[^}]*engine: "gemini"/.test(index) ? ok("DEFAULT_SETTINGS.engine is gemini") : bad("DEFAULT_SETTINGS.engine is not gemini")
index.includes('engine: stored.engine ?? DEFAULT_SETTINGS.engine ?? "gemini"') ? ok("loadSettings falls back to gemini") : bad("loadSettings fallback is not gemini")
state.includes('settings?.engine === "phonic" ? "phonic" : "gemini"') ? ok("call start picks gemini unless phonic is saved") : bad("call start default is not gemini")
;(gui.includes('settings?.engine === "phonic" ? "phonic" : "gemini"') || (gui.includes("savedEngine(settings)") && /if \(engine === "phonic" \|\| engine === "grok"\) return engine\s*return "gemini"/.test(ptt))) ? ok("engine pill defaults to gemini") : bad("engine pill default is not gemini")
;(settings.includes('createSignal("gemini")') || settings.includes('createSignal<VoiceEngine>("gemini")')) ? ok("settings page defaults to gemini") : bad("settings page default is not gemini")

const db = process.argv[2] || path.join(os.homedir(), ".local", "share", "opencode", "opencode.db")
if (!fs.existsSync(db)) {
  console.log(`skip saved setting: no database at ${db}`)
} else {
  const { DatabaseSync } = require("node:sqlite")
  const conn = new DatabaseSync(db, { readOnly: true })
  const key = "plugin:" + Buffer.from("phonic-voice", "utf16le").swap16().toString("hex") + ":settings"
  const row = conn.prepare("select value from kv where key = ?").get(key)
  if (!row) console.log("ok   no saved settings row; the code default (gemini) applies")
  else {
    const value = JSON.parse(String(row.value))
    value.engine === "gemini" || value.engine === undefined ? ok(`saved engine: ${value.engine ?? "(unset, so gemini)"}`) : bad(`saved engine is ${value.engine}`)
    console.log(`info saved geminiTurnTaking: ${value.geminiTurnTaking ?? "(unset, so patient)"}`)
  }
}
if (failures > 0) {
  console.log(`\n${failures} default-engine check(s) failed`)
  process.exit(1)
}
console.log("\nGemini is the default engine")
