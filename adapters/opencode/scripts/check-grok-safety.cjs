/**
 * Grok integration safety check: Phonic and Gemini paths untouched, Gemini still
 * the default, and no xAI key path in the window bundle.
 *   node scripts/check-grok-safety.cjs <baseline plugin folder (r6)>
 */
const fs = require("fs")
const path = require("path")
const crypto = require("crypto")
const root = path.join(__dirname, "..")
const base = process.argv[2]
if (!base) {
  console.log("usage: node scripts/check-grok-safety.cjs <baseline folder with src/>")
  process.exit(2)
}
let failures = 0
const ok = (m) => console.log("ok   " + m)
const bad = (m) => {
  failures += 1
  console.log("FAIL " + m)
}
const read = (dir, file) => fs.readFileSync(path.join(dir, file), "utf8")
const hash = (dir, file) => crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, file))).digest("hex")

for (const file of ["src/voice/phonic.ts", "src/voice/protocol.ts", "src/voice/bridge.ts", "src/voice/gemini.ts", "src/voice/audio.ts", "src/gui/gemini-tuning.ts"]) {
  hash(root, file) === hash(base, file) ? ok(`${file} byte-identical (${hash(root, file).slice(0, 12)})`) : bad(`${file} changed`)
}
/** A named block, from its start to the next blank-line-separated top-level item. */
function block(text, start) {
  const at = text.indexOf(start)
  if (at < 0) return null
  let depth = 0
  for (let i = text.indexOf("{", at) >= 0 ? at : at; i < text.length; i += 1) {
    if (text[i] === "{" || text[i] === "[" || text[i] === "(") depth += 1
    if (text[i] === "}" || text[i] === "]" || text[i] === ")") {
      depth -= 1
      if (depth === 0) return text.slice(at, i + 1)
    }
  }
  return text.slice(at)
}
const blocks = [
  ["src/index.ts", "const SYSTEM_PROMPT = ["],
  ["src/index.ts", "const AGENT_TOOLS"],
  ["src/index.ts", "async function ensureAgent("],
  ["src/index.ts", "async function mintGeminiToken("],
  ["src/gui/state.ts", "function callPrompt("],
  ["src/gui/state.ts", "function inlineTools()"],
  ["src/gui/state.ts", "async function handleTool("],
  ["src/gui/state.ts", "call = phonic.startCall({"],
  ["src/gui/state.ts", "call = gemini.startGemini({"],
]
for (const [file, start] of blocks) {
  const a = block(read(root, file), start)
  const b = block(read(base, file), start)
  a !== null && a === b ? ok(`${file}: "${start}" unchanged`) : bad(`${file}: "${start}" changed or missing`)
}
const index = read(root, "src/index.ts")
const state = read(root, "src/gui/state.ts")
;/DEFAULT_SETTINGS: VoiceSettings = \{[^}]*engine: "gemini"/.test(index) ? ok("DEFAULT_SETTINGS.engine is gemini") : bad("DEFAULT_SETTINGS.engine is not gemini")
index.includes('engine: stored.engine ?? DEFAULT_SETTINGS.engine ?? "gemini"') ? ok("loadSettings falls back to gemini") : bad("loadSettings fallback")
state.includes('settings?.engine === "phonic" ? "phonic" : "gemini"') ? ok("call start: gemini unless phonic or grok is saved") : bad("call start default")
read(root, "src/gui/settings.tsx").includes('createSignal<VoiceEngine>("gemini")') ? ok("settings page defaults to gemini") : bad("settings page default")
;/return "gemini"/.test(read(root, "src/gui/grok-ptt.ts")) ? ok("UI engine reader defaults to gemini") : bad("UI engine reader default")
const bundle = path.join(root, "dist/gui-experimental.cjs")
if (fs.existsSync(bundle)) {
  const js = fs.readFileSync(bundle, "utf8")
  !/client_secrets|process\.env\.XAI_API_KEY|readXaiKey/.test(js) ? ok("window bundle has no xAI key path (no client_secrets, no XAI_API_KEY read)") : bad("window bundle references the xAI key path")
  js.includes("xai-client-secret.") ? ok("window bundle authenticates with the ephemeral subprotocol") : bad("no ephemeral subprotocol in bundle")
} else bad("dist/gui-experimental.cjs missing (run vite build first)")
console.log(failures === 0 ? "\nall grok safety checks passed" : `\n${failures} grok safety check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
