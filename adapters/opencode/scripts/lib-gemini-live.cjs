/**
 * Helpers for the LIVE Gemini checks (D7 harness, D8 soak). These make real,
 * billed API calls, so both scripts refuse to go live without --live.
 *
 * The key is read the same way the plugin reads it (environment, then
 * `opencode auth export`), kept in memory, and never printed or written.
 * Speech is made with Windows speech synthesis and converted with ffmpeg.
 */
const { execFileSync } = require("child_process")
const fs = require("fs")
const os = require("os")
const path = require("path")

function readGoogleKey() {
  for (const name of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"]) {
    const value = process.env[name]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  try {
    const raw = execFileSync("opencode", ["auth", "export"], { encoding: "utf8", timeout: 15_000, windowsHide: true, shell: true, stdio: ["ignore", "pipe", "ignore"] })
    for (const entry of JSON.parse(raw)) {
      const id = entry && entry.integrationID
      const key = entry && entry.value && entry.value.key
      if ((id === "google" || id === "gemini") && typeof key === "string" && key) return key
    }
  } catch {
    // Fall through.
  }
  return ""
}

async function mintToken(key) {
  const response = await fetch(`https://generativelanguage.googleapis.com/v1alpha/auth_tokens?key=${encodeURIComponent(key)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ uses: 1 }),
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error(`token mint failed with HTTP ${response.status}`)
  const body = await response.json()
  if (typeof body.name !== "string" || !body.name) throw new Error("no token returned")
  return body.name
}

/** Text to 16 kHz mono PCM16 via Windows speech synthesis + ffmpeg. */
function speech(text, dir) {
  const wav = path.join(dir, `tts-${Date.now()}-${Math.random().toString(36).slice(2)}.wav`)
  const pcm = wav.replace(/\.wav$/, ".pcm")
  const script = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.SetOutputToWaveFile('${wav.replace(/'/g, "''")}'); $s.Speak('${text.replace(/'/g, "''")}'); $s.Dispose()`
  execFileSync("powershell", ["-NoProfile", "-Command", script], { stdio: "ignore", windowsHide: true })
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", wav, "-f", "s16le", "-ar", "16000", "-ac", "1", pcm], { stdio: "ignore" })
  const data = fs.readFileSync(pcm)
  fs.rmSync(wav, { force: true })
  fs.rmSync(pcm, { force: true })
  return data
}

const FRAME_BYTES = 640 // 20 ms at 16 kHz PCM16
const SILENCE = Buffer.alloc(FRAME_BYTES).toString("base64")

/** Streams PCM to the engine at real time, 20 ms per frame. */
async function stream(handle, pcm) {
  for (let i = 0; i < pcm.length; i += FRAME_BYTES) {
    const frame = Buffer.alloc(FRAME_BYTES)
    pcm.copy(frame, 0, i, Math.min(pcm.length, i + FRAME_BYTES))
    handle.sendAudio(frame.toString("base64"))
    await new Promise((r) => setTimeout(r, 20))
  }
}

/** Streams silence for `ms`, like an open microphone in a quiet room. */
async function silence(handle, ms, stop = () => false) {
  const end = Date.now() + ms
  while (Date.now() < end && !stop()) {
    handle.sendAudio(SILENCE)
    await new Promise((r) => setTimeout(r, 20))
  }
}

function prerequisites() {
  const has = (cmd, args) => {
    try {
      execFileSync(cmd, args, { stdio: "ignore", windowsHide: true, timeout: 20_000 })
      return true
    } catch {
      return false
    }
  }
  return {
    node22WebSocket: typeof globalThis.WebSocket === "function",
    ffmpeg: has("ffmpeg", ["-version"]),
    windowsSpeech: process.platform === "win32" && has("powershell", ["-NoProfile", "-Command", "Add-Type -AssemblyName System.Speech"]),
    googleKeyFound: readGoogleKey().length > 0,
  }
}

function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phonic-gemini-live-"))
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

module.exports = { readGoogleKey, mintToken, speech, stream, silence, prerequisites, tmp }
