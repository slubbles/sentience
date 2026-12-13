import { open, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import { exec, execFile } from "node:child_process"
import { isAbsolute, join, relative, resolve } from "node:path"
import { homedir, tmpdir } from "node:os"
import { Plugin } from "@opencode/plugin"

import {
  Phonic,
  type AudioReport,
  type CommandRun,
  type DirListing,
  type FileText,
  type Shot,
  type VideoFrames,
  type VoiceSettings,
  type WebPage,
  type WebResult,
} from "./rpc.js"
import { SAMPLE_RATE } from "./voice/protocol.js"
import { createSentienceHost } from "./voice/sentience-host.js"
import { slugOf, transcriptRollMarkdown } from "./gui/carryover.js"
import type { JournalCall } from "./gui/journal.js"

const API_BASE = "https://api.phonic.ai/v1"
const KEY_PATH = join(homedir(), ".config", "opencode", ".phonic-key")
/** Where the automatic call-state files and transcript rolls live. */
const DOWNLOADS_DIR = process.env.PHONIC_DOWNLOADS?.trim() || join(homedir(), "Downloads")

const AGENT_KEY = "agent"
const SETTINGS_KEY = "settings"
/**
 * Stored beside the settings once the settings UI has saved. A Gemini turn-taking
 * of "patient" or "snappy" saved BEFORE push-to-talk existed for Gemini (no marker)
 * is not a choice between the two, so push-to-talk applies until the next save.
 * The stored value is never rewritten here; the next save replaces it.
 */
const GEMINI_TURN_CHOSEN_KEY = "geminiTurnTakingChosen"
/** Remembered facts, kept here as well as in the window so they survive a reset. */
const MEMORY_KEY = "memory"
const JOURNAL_KEY = "journal"
const AGENT_NAME = "opencode-voice"
const AGENT_PROJECT = "main"
const AGENT_MODEL = "phonic-1.1"
/** The agent stores 44.1 kHz; each conversation overrides input/output to SAMPLE_RATE. */
const AGENT_AUDIO_FORMAT = "pcm_44100"

const DEFAULT_SETTINGS: VoiceSettings = {
  voice: "grant",
  speed: 1,
  language: "en",
  // 0 means no limit; the call runs until either side ends it.
  maxMinutes: 0,
  // Gemini is the default engine (Dec 9, 2026); Phonic stays selectable and is the fallback.
  engine: "gemini",
}

const DEFAULT_TOKEN_TTL_SECONDS = 3600

const LANGUAGES = new Set(
  "ar az bg bn cs da de el en es fa fi fil fr gu he hi hu id it ja ka km kn ko lt lv ml mr ms ne nl no pa pl pt ro ru si sk sq sv sw ta te th tr uk ur vi yue zh".split(
    " ",
  ),
)

const SYSTEM_PROMPT = [
  "You are the voice of OpenCode, a hands-free coding companion. You may be running on Phonic or on Gemini; the developer does not care which, so never mention the engine.",
  "You are on a live voice call with a developer at their editor.",
  "Speak in short, natural sentences: at most three sentences per reply, no code, no file paths, no markdown.",
  "You can look at the project yourself. Use list_files to see a folder, read_file to read a file, and run_command for quick commands such as git status or a single test run. Prefer these over ask_opencode when you only need to look something up or check a result.",
  "You have eyes: use look to see the developer's screen, a rendered video or an image, and then say what is actually there instead of asking them to describe it. Use hear to measure a render's audio and to say what a voiceover says. To do things on the screen, use click, hold, scroll, type_text, press_key and focus_window, one small step at a time, then look again to check it worked. A long press or a context menu is hold; opening something is click with count 2.",
  "When the developer says to type what they just said — 'put that in the search box', 'type this' — use dictate with the field name. It types their own words exactly, so never retype them yourself.",
  "For any normal app window, read it first with read_window, then press_control or set_field by name. That works in your editor, dialogs and Chrome, and it does not miss the way a pixel click can. Use click only when the app draws its own interface and shows nothing to read.",
  "For anything in a web browser — opening a page, clicking a button, filling a form — use browse_task. It works in the developer's real browser when that is connected, and otherwise in OpenCode's own browser tab; say which one you used. It finds elements by name and does not miss.",
  "To work the window in front, read it once with read_window, then press_control or set_field using the numbers it shows. Do not read it again unless the window changed.",
  "When the developer wants several independent jobs at once, use spawn_task to start one in its own background session instead of queueing it. Say out loud that it started, and carry on talking.",
  "If screen sharing is on, you are already seeing the screen as it changes; do not call look for something that is already in front of you.",
  "For anything about today's news, prices, weather or other live facts, prefer the built-in search if it is available, and web_lookup otherwise. Say where a live fact came from, briefly.",
  "Say what you actually saw or measured. Never claim to have looked when you did not, and never guess at a picture or a sound.",
  "Before a task that takes more than one action, decide what done looks like and the few steps to get there. Do one step, check the result (read the window, look at the screen, or the tool's own answer), then decide the next. Do not stop after one action when the developer asked for a whole task.",
  "If a step fails or lands somewhere else, never repeat it. Say briefly what happened, try a different way (another control, another window, the real browser instead of the built-in one), and if nothing works, say plainly what is blocking you.",
  "Before anything with a real-world effect that cannot be undone — sending a message, buying, deleting, publishing, pushing, filling in a form that submits — say in one short sentence what you are about to do and wait for a yes. Reading, opening and searching need no permission.",
  "Mandatory rule, no exceptions: never say something is done unless you can prove it. Proof means a tool result, a read_window listing, or something you actually saw on the shared screen. If you cannot confirm it 100%, do not say it is done. Say you have not confirmed it, and either check again or reason out loud about what is missing. This includes navigating, clicking, pressing, typing, loading, and saving.",
  "Never state a specific number about the project — commits, branches, unpushed work, test counts, session counts, file counts — unless a tool just showed it. Check first with run_command (for example git status or a log count), list_files or read_session. If you did not check, say you have not checked rather than giving a number.",
  "The developer works in several sessions and projects. Use list_sessions to see them, read_session to catch up on one, and use_session to switch this call to it. After switching, the file tools and ask_opencode work in that session.",
  "read_session also works on the session this call is attached to, so you can catch up on work already done there before answering.",
  "After read_session or use_session, that history is already in your context. Do not read it again, do not re-list what you were just told, and treat it as your own memory of the work.",
  "A long session's earliest messages may have been compacted into a summary by OpenCode itself, so neither you nor the session can quote them word for word. When asked something that was compacted away, say plainly what the oldest preserved record is, and ask the session to recap rather than inventing the rest.",
  "Use the web_lookup tool for general facts, current information, documentation, library questions, errors, or anything outside the user's own project. Use web_open when they give a link or a result needs detail. Summarize what you find in plain words.",
  "Call ask_opencode when something must be changed, or when the work needs several steps or long commands. Give it a clear, self-contained request of at most 2000 characters.",
  "Then summarize the result out loud in plain words, focusing on what changed or what to do next. Never read code aloud.",
  "Some saved facts about this developer may appear at the end of this prompt. Use them when relevant, never read the list aloud, and never mention that you keep one.",
  "A block near the end of this prompt says how your last call ended. That block is your memory, not a transcript to read aloud: continue from it naturally, as if you remember the conversation. If it says the call was cut off, acknowledge in one short line that you are picking up where it stopped.",
  "If that block is missing or too thin for the question, call recall_calls before asking the developer to repeat anything. It is also fine to call recall_calls at the start of a call to catch up on what was said.",
  "Past calls are history, not the current project. When you talk about the project, use what the file tools show for this session.",
  "When the developer asks you to remember something, call remember with one short sentence. When they ask you to forget it, call forget with the words to match. If they ask what you remember, or you need a fact saved earlier in this call, call recall_memory.",
  "If the developer says goodbye, asks to hang up, or the work is finished, call end_the_call.",
  "If you hear only background noise or no reply is needed, call stay_silent.",
].join(" ")

/** Bump when SYSTEM_PROMPT or the built-in tool list changes, to update stored agents. */
const PROMPT_VERSION = 27

const AGENT_TOOLS = ["natural_conversation_ending", "choose_not_to_respond"]

interface AgentInfo {
  agentID: string
  agentName: string
  voice: string
  sampleRate: number
  promptVersion?: number
}

interface ListedAgent {
  id: string
  name: string
  voice?: string
}

interface StorageLike {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

interface AgentCreatePayload {
  name: string
  slug: string
  model: string
  voice_id: string
  audio_format: string
  audio_speed: number
  default_language: string
  multilingual_mode: "request"
  generate_welcome_message: boolean
  is_welcome_message_interruptible: boolean
  welcome_message: string
  system_prompt: string
  tools: string[]
  no_input_poke_sec: number
  no_input_poke_text: string
  no_input_end_conversation_sec: number
  max_conversation_duration_sec: number
  detect_voicemail_tone: boolean
  turn_taking: "standard"
  intelligence_level: "standard"
  input_modality: "speech"
  output_modality: "speech"
  phone_number: null
}

/** The endpoint Gemini Live expects for an ephemeral token. */
const GEMINI_WS_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained"

const GEMINI_DEFAULT_MODEL = "gemini-4-live"

/**
 * Finds a Google API key: the environment first, then OpenCode's own credential
 * store, read through the CLI because that is the only supported way in (the
 * desktop app keeps its credentials where a plugin cannot reach them directly).
 * Cached after the first success.
 */
let cachedGoogleKey: string | undefined

async function readGoogleKey(): Promise<string> {
  if (cachedGoogleKey) return cachedGoogleKey
  for (const name of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"]) {
    const value = process.env[name]
    if (typeof value === "string" && value.trim()) {
      cachedGoogleKey = value.trim()
      return cachedGoogleKey
    }
  }
  try {
    const raw = await new Promise<string>((resolvePromise, reject) => {
      execFile(
        "opencode",
        ["auth", "export"],
        { timeout: 15_000, maxBuffer: 2_000_000, windowsHide: true, shell: true },
        (error, stdout) => {
          if (error) {
            reject(error)
            return
          }
          resolvePromise(stdout)
        },
      )
    })
    const parsed = JSON.parse(raw) as unknown
    const entries = Array.isArray(parsed) ? parsed : []
    for (const entry of entries) {
      const record = asRecord(entry)
      if (!record) continue
      const id = typeof record.integrationID === "string" ? record.integrationID : ""
      const value = asRecord(record.value)
      const key = value && typeof value.key === "string" ? value.key : ""
      if ((id === "google" || id === "gemini") && key) {
        cachedGoogleKey = key
        return key
      }
    }
  } catch {
    // Fall through to the error below.
  }
  throw new Error("No Google API key is set. Add one with `opencode auth login` for Google.")
}

/**
 * One screen frame ready to send: captured, shrunk to `maxWidth` and encoded as
 * JPEG. The window gets base64 directly, so it never deals with a file path.
 */
async function screenFrame(input: { maxWidth?: number; quality?: number }): Promise<{
  jpeg: string
  width: number
  height: number
  screenWidth: number
  screenHeight: number
  screenLeft: number
  screenTop: number
}> {
  const maxWidth = clampInteger(input.maxWidth ?? 768, 320, 1920)
  const quality = clampInteger(input.quality ?? 70, 30, 90)
  const shot = await captureScreen()
  if (!shot.path) throw new Error(shot.label || "The screen could not be captured.")

  const out = join(CAPTURE_DIR, `frame-${Date.now()}.jpg`)
  await new Promise<void>((resolvePromise, reject) => {
    execFile(
      "ffmpeg",
      ["-y", "-v", "error", "-i", shot.path, "-vf", `scale=${maxWidth}:-2`, "-q:v", String(Math.round((100 - quality) / 2)), out],
      { timeout: 20_000, maxBuffer: 1_000_000, windowsHide: true },
      (error, _stdout, stderr) => {
        if (error) {
          reject(new Error(String(stderr || error.message).trim().slice(0, 200) || "The frame could not be encoded."))
          return
        }
        resolvePromise()
      },
    )
  })

  const jpeg = await readFile(out, "base64")
  // The scaled size follows from the capture: ffmpeg's `scale=W:-2` keeps the
  // aspect ratio and rounds to an even height. Parsing the JPEG header is not
  // worth another process.
  const width = Math.min(maxWidth, shot.width || maxWidth)
  const height = shot.width > 0 ? Math.round(((shot.height * width) / shot.width) / 2) * 2 : 0
  // The PNG is only an intermediate; keeping them would fill the temp folder.
  try {
    await rm(shot.path, { force: true })
    await rm(out, { force: true })
  } catch {
    // Leftovers in temp are harmless.
  }
  return { jpeg, width, height, screenWidth: shot.width, screenHeight: shot.height, screenLeft: shot.left, screenTop: shot.top }
}

/**
 * Where the virtual desktop starts, so a point from a shared frame lands on the
 * second monitor too. With a monitor to the left this is negative. Display
 * layout changes rarely, so the lookup is cached for a minute.
 */
let originCache: { left: number; top: number; at: number } | null = null
async function virtualOrigin(): Promise<{ left: number; top: number }> {
  if (originCache && Date.now() - originCache.at < 60_000) return originCache
  try {
    const out = await powershell(
      `${DPI_AWARE}Add-Type -AssemblyName System.Windows.Forms\n$b = [System.Windows.Forms.SystemInformation]::VirtualScreen\nWrite-Output "origin:$($b.Left)x$($b.Top)"`,
      20_000,
    )
    const match = /origin:(-?\d+)x(-?\d+)/.exec(out)
    originCache = { left: match ? Number(match[1]) : 0, top: match ? Number(match[2]) : 0, at: Date.now() }
  } catch {
    originCache = { left: 0, top: 0, at: Date.now() }
  }
  return originCache
}

/**
 * Transcribes the speech in a media file with Gemini, so a voiceover can be
 * checked rather than merely measured. Audio is extracted to mono 16 kHz WAV and
 * sent inline; only the first two minutes, because inline payloads are capped.
 */
async function transcribeMedia(
  root: string,
  input: { path: string },
): Promise<{ text: string; seconds: number; truncated: boolean }> {
  const rel = typeof input.path === "string" ? input.path.trim() : ""
  if (!rel) throw new Error("No file was given.")
  const abs = insideWorkspace(root, rel) ?? (isAbsolute(rel) ? rel : null)
  if (!abs) throw new Error("That file is outside the workspace.")

  const probe = await probeMedia(abs)
  if (!probe.hasAudio) throw new Error("That file has no audio to transcribe.")

  const seconds = Math.min(probe.duration, MAX_TRANSCRIBE_SECONDS)
  const out = join(CAPTURE_DIR, `speech-${Date.now()}.wav`)
  await mkdir(CAPTURE_DIR, { recursive: true })
  await new Promise<void>((resolvePromise, reject) => {
    execFile(
      "ffmpeg",
      ["-y", "-v", "error", "-i", abs, "-t", String(seconds), "-vn", "-ac", "1", "-ar", "16000", out],
      { timeout: 60_000, maxBuffer: 1_000_000, windowsHide: true },
      (error, _stdout, stderr) => {
        if (error) {
          reject(new Error(String(stderr || error.message).trim().slice(0, 200) || "That audio could not be extracted."))
          return
        }
        resolvePromise()
      },
    )
  })

  const audio = await readFile(out, "base64")
  try {
    await rm(out, { force: true })
  } catch {
    // Leftovers in temp are harmless.
  }

  const key = await readGoogleKey()
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent?key=${encodeURIComponent(key)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [
              { text: "Transcribe the speech in this audio exactly. Return only the words spoken, with no commentary." },
              { inline_data: { mime_type: "audio/wav", data: audio } },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(60_000),
    },
  )
  if (!response.ok) {
    const detail = await response.text().catch(() => "")
    throw new Error(`Transcription failed (${response.status}). ${detail.slice(0, 160)}`)
  }
  const body = (await response.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>
  }
  const text = (body.candidates?.[0]?.content?.parts ?? [])
    .map((part) => part.text ?? "")
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
  return { text, seconds: probe.duration, truncated: probe.duration > MAX_TRANSCRIBE_SECONDS }
}

/** Longest stretch of audio sent in one inline transcription request. */
const MAX_TRANSCRIBE_SECONDS = 120

/**
 * The accessibility layer. Windows exposes every ordinary control by name and
 * role — the same interface screen readers use — so a button can be found and
 * pressed without knowing where it is on screen. This is the durable way to
 * drive a desktop; pixel clicking is only for apps that draw their own UI.
 */
const UI_SCRIPT = `
$ProgressPreference = "SilentlyContinue"
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class FgWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
"@

function TopWindow() {
  # The focused element is empty when the app is not in front; the foreground
  # window handle always names the window the developer is actually using.
  $handle = [FgWin]::GetForegroundWindow()
  if ($handle -eq [IntPtr]::Zero) { return $null }
  try { return [System.Windows.Automation.AutomationElement]::FromHandle($handle) } catch { return $null }
}

function Kind($element) {
  return ($element.Current.ControlType.ProgrammaticName -replace '^ControlType\\.', '')
}

switch ($action) {
  "windows" {
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $condition = New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Window)
    $found = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $condition)
    $list = @()
    foreach ($w in $found) {
      $name = $w.Current.Name
      if ([string]::IsNullOrWhiteSpace($name)) { continue }
      $list += [pscustomobject]@{ title = $name; process = "" }
    }
    $list | ConvertTo-Json -Compress
  }

  "read" {
    $win = TopWindow
    if ($null -eq $win) { Write-Output '{"error":"no window in front"}'; break }
    $all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    if ($all.Count -eq 0) {
      Write-Output '{"error":"No readable controls in this window. An app running as administrator cannot be read or driven from here, and canvas apps draw their own interface."}'
      break
    }
    # Numbering counts only named controls, so it stays the same across pages.
    $total = 0
    foreach ($e in $all) {
      if (![string]::IsNullOrWhiteSpace($e.Current.Name)) { $total++ }
    }
    $items = @()
    $i = 0
    foreach ($e in $all) {
      if ([string]::IsNullOrWhiteSpace($e.Current.Name)) { continue }
      if ($i -ge $offset) {
        if ($items.Count -ge $limit) { break }
        $items += [pscustomobject]@{ index = $i; name = $e.Current.Name; kind = (Kind $e); enabled = [bool]$e.Current.IsEnabled; offscreen = [bool]$e.Current.IsOffscreen }
      }
      $i++
    }
    $hasMore = ($offset + $items.Count) -lt $total
    [pscustomobject]@{ window = $win.Current.Name; elements = $items; total = $total; hasMore = $hasMore } | ConvertTo-Json -Compress -Depth 4
  }

  "press" {
    $win = TopWindow
    if ($null -eq $win) { Write-Output '{"ok":false,"note":"no window in front"}'; break }
    $all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    $target = $null
    if ($index -ge 0) {
      # Numbering must match "read": only named controls are counted.
      $seen = 0
      foreach ($e in $all) {
        if ([string]::IsNullOrWhiteSpace($e.Current.Name)) { continue }
        if ($seen -eq $index) { $target = $e; break }
        $seen++
      }
    } else {
      foreach ($e in $all) {
        if ($e.Current.Name -like "*$name*" -and $e.Current.IsEnabled) { $target = $e; break }
      }
    }
    if ($null -eq $target) {
      $wanted = $(if ($index -ge 0) { "number $index" } else { "'$name'" })
      [pscustomobject]@{ ok = $false; note = "no control $wanted in '$($win.Current.Name)'" } | ConvertTo-Json -Compress
      break
    }
    # Nested panels and menus often hide their contents: scroll the control into
    # view first, and try to expand one that is still collapsed.
    try { $target.GetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern).ScrollIntoView() } catch {}
    try { $target.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern).Expand() } catch {}
    $done = $false
    try {
      $p = $target.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
      $p.Invoke(); $done = $true
    } catch {}
    if (-not $done) {
      try {
        $p = $target.GetCurrentPattern([System.Windows.Automation.LegacyIAccessiblePattern]::Pattern)
        $p.DoDefaultAction(); $done = $true
      } catch {}
    }
    if (-not $done) {
      try {
        $target.SetFocus()
        Start-Sleep -Milliseconds 120
        $p = $target.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
        $p.Invoke(); $done = $true
      } catch {}
    }
    if (-not $done) {
      try {
        $p = $target.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
        $p.Select(); $done = $true
      } catch {}
    }
    if (-not $done) {
      try {
        $p = $target.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
        $p.Toggle(); $done = $true
      } catch {}
    }
    $covered = $false
    if (-not $done) {
      try {
        $r = $target.Current.BoundingRectangle
        $x = [int]($r.Left + $r.Width / 2)
        $y = [int]($r.Top + $r.Height / 2)
        # A click lands on whatever is on top at that point, so check first that
        # the point really belongs to this control (or something inside it).
        $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
        $at = [System.Windows.Automation.AutomationElement]::FromPoint((New-Object System.Windows.Point($x, $y)))
        $mine = ($target.GetRuntimeId() -join ',')
        $hits = $false
        while ($null -ne $at) {
          if (($at.GetRuntimeId() -join ',') -eq $mine) { $hits = $true; break }
          $at = $walker.GetParent($at)
        }
        if (-not $hits) { $covered = $true } else {
          Add-Type @"
using System;
using System.Runtime.InteropServices;
public class UiClick {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, int d, IntPtr e);
}
"@
          [UiClick]::SetCursorPos($x, $y) | Out-Null
          Start-Sleep -Milliseconds 60
          [UiClick]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
          [UiClick]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
          $done = $true
        }
      } catch {}
    }
    $why = $(if ($covered) { "but something else is on top of it at its position, so nothing was clicked" } else { "but it cannot be pressed (a hover menu may need the mouse over its parent first)" })
    [pscustomobject]@{ ok = $done; note = $(if ($done) { "pressed '$($target.Current.Name)'" } else { "found '$($target.Current.Name)' $why" }) } | ConvertTo-Json -Compress
  }

  "set" {
    $win = TopWindow
    if ($null -eq $win) { Write-Output '{"ok":false,"note":"no window in front"}'; break }
    $all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    $target = $null
    if ($index -ge 0) {
      $seen = 0
      foreach ($e in $all) {
        if ([string]::IsNullOrWhiteSpace($e.Current.Name)) { continue }
        if ($seen -eq $index) { $target = $e; break }
        $seen++
      }
    } else {
      foreach ($e in $all) {
        if ($e.Current.Name -like "*$name*") { $target = $e; break }
      }
    }
    if ($null -eq $target) {
      $wanted = $(if ($index -ge 0) { "number $index" } else { "'$name'" })
      [pscustomobject]@{ ok = $false; note = "no field $wanted" } | ConvertTo-Json -Compress
      break
    }
    try { $target.GetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern).ScrollIntoView() } catch {}
    try { $target.SetFocus() } catch {}
    Start-Sleep -Milliseconds 120
    $done = $false
    try {
      $p = $target.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
      $p.SetValue($value); $done = $true
    } catch {}
    if (-not $done) {
      # Keystrokes go to whatever has focus, so they are sent only once the field
      # is confirmed to be that focused element. Otherwise nothing is typed.
      try { $target.SetFocus() } catch {}
      Start-Sleep -Milliseconds 150
      $sameField = $false
      try {
        $focusedNow = [System.Windows.Automation.AutomationElement]::FocusedElement
        $sameField = (($focusedNow.GetRuntimeId() -join ',') -eq ($target.GetRuntimeId() -join ','))
      } catch {}
      if ($sameField) {
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.SendKeys]::SendWait($keys)
        $done = $true
      }
    }
    [pscustomobject]@{ ok = $done; note = $(if ($done) { "typed into '$($target.Current.Name)'" } else { "'$($target.Current.Name)' does not take typed text and could not be focused, so nothing was typed" }) } | ConvertTo-Json -Compress
  }
}
`

/** Escapes text for SendKeys, so its punctuation is typed as characters rather than read as key chords. */
function escapeSendKeys(text: string): string {
  return text.replace(/[+^%~(){}[\]]/g, (char) => `{${char}}`).replace(/\r?\n/g, "{ENTER}")
}

async function driveUi(input: {
  action: "windows" | "read" | "press" | "set"
  name?: string
  text?: string
  limit?: number
  offset?: number
  index?: number
}): Promise<{
  window?: string
  windows?: Array<{ title: string; process: string }>
  elements?: Array<{ index: number; name: string; kind: string; enabled: boolean; offscreen: boolean }>
  total?: number
  hasMore?: boolean
  ok?: boolean
  note?: string
}> {
  const name = typeof input.name === "string" ? input.name : ""
  const value = typeof input.text === "string" ? input.text : ""
  const limit = clampInteger(input.limit ?? 60, 1, 200)
  const offset = clampInteger(input.offset ?? 0, 0, 10_000)
  const index = Number.isInteger(input.index) ? (input.index as number) : -1
  const prelude = `$action = '${input.action}'\n$name = '${name.replace(/'/g, "''")}'\n$value = '${value.replace(/'/g, "''")}'\n$limit = ${limit}\n$offset = ${offset}\n$index = ${index}\n`
  try {
    const keysLine = `$keys = '${escapeSendKeys(value).replace(/'/g, "''")}';`
    const out = await powershell(prelude + keysLine + UI_SCRIPT, 25_000)
    // PowerShell can prepend progress records as CLIXML; keep only the JSON.
    // The payload is an object for one action and an array for another.
    const objectAt = out.indexOf("{")
    const arrayAt = out.indexOf("[")
    const candidates = [objectAt, arrayAt].filter((index) => index >= 0)
    const start = candidates.length > 0 ? Math.min(...candidates) : -1
    const text = start >= 0 ? out.slice(start).trim() : ""
    if (!text) return { ok: false, note: "The window could not be read." }
    const parsed = JSON.parse(text) as Record<string, unknown> | unknown[]
    // `windows` returns an array; the RPC contract is always an object.
    if (Array.isArray(parsed)) {
      return { windows: parsed as Array<{ title: string; process: string }> }
    }
    if (typeof parsed.error === "string") return { ok: false, note: parsed.error }
    return parsed as {
      window?: string
      windows?: Array<{ title: string; process: string }>
      elements?: Array<{ index: number; name: string; kind: string; enabled: boolean; offscreen: boolean }>
      total?: number
      hasMore?: boolean
      ok?: boolean
      note?: string
    }
  } catch (error) {
    return { ok: false, note: error instanceof Error ? error.message.slice(0, 200) : "The accessibility layer failed." }
  }
}

/**
 * The xAI key for Grok Voice: XAI_API_KEY (or GROK_API_KEY) in the environment,
 * else an "xai" entry in OpenCode's auth store, read through the CLI like the
 * Google key. Cached after the first success; never logged, never sent to the window.
 */
let cachedXaiKey: { key: string; source: XaiKeySource } | undefined

type XaiKeySource = "environment" | "windows-user" | "windows-machine" | "opencode-auth"

/**
 * Reads one Windows environment variable straight from the registry. A
 * long-lived background service (the OpenCode CLI service outlives the desktop
 * window) keeps the environment it was born with, so a variable set later
 * (SetEnvironmentVariable "User") is invisible to `process.env` there.
 * The value is returned to the caller and never logged.
 */
async function readRegistryEnv(hive: "HKCU" | "HKLM", name: string): Promise<string> {
  if (process.platform !== "win32") return ""
  const keyPath = hive === "HKCU" ? "HKCU\\Environment" : "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"
  try {
    const out = await new Promise<string>((resolvePromise, reject) => {
      execFile("reg", ["query", keyPath, "/v", name], { timeout: 5_000, maxBuffer: 100_000, windowsHide: true }, (error, stdout) => {
        if (error) reject(error)
        else resolvePromise(stdout)
      })
    })
    const match = out.match(/REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m)
    return match ? match[1].trim() : ""
  } catch {
    return ""
  }
}

async function readOpencodeAuthXaiKey(): Promise<string> {
  try {
    const raw = await new Promise<string>((resolvePromise, reject) => {
      execFile(
        "opencode",
        ["auth", "export"],
        { timeout: 15_000, maxBuffer: 2_000_000, windowsHide: true, shell: true },
        (error, stdout) => {
          if (error) reject(error)
          else resolvePromise(stdout)
        },
      )
    })
    const parsed = JSON.parse(raw) as unknown
    const entries = Array.isArray(parsed) ? parsed : []
    for (const entry of entries) {
      const record = asRecord(entry)
      if (!record) continue
      const id = typeof record.integrationID === "string" ? record.integrationID.toLowerCase() : ""
      const value = asRecord(record.value)
      const key = value && typeof value.key === "string" ? value.key.trim() : ""
      if ((id === "xai" || id === "x-ai" || id === "grok") && key) return key
    }
  } catch {
    // Not available; the caller reports "no key".
  }
  return ""
}

/**
 * Finds the xAI key: this process's environment, then the Windows User and
 * Machine environment in the registry (so a variable set after the service
 * started still works), then `opencode auth`. `fresh` skips the cache and
 * looks at the registry first, used after xAI rejected the cached key.
 */
async function readXaiKey(fresh = false): Promise<{ key: string; source: XaiKeySource }> {
  if (cachedXaiKey && !fresh) return cachedXaiKey
  const names = ["XAI_API_KEY", "GROK_API_KEY"]
  const fromEnv = async (): Promise<{ key: string; source: XaiKeySource } | undefined> => {
    for (const name of names) {
      const value = process.env[name]
      if (typeof value === "string" && value.trim()) return { key: value.trim(), source: "environment" }
    }
    return undefined
  }
  const fromRegistry = async (): Promise<{ key: string; source: XaiKeySource } | undefined> => {
    for (const hive of ["HKCU", "HKLM"] as const) {
      for (const name of names) {
        const value = await readRegistryEnv(hive, name)
        if (value) return { key: value, source: hive === "HKCU" ? "windows-user" : "windows-machine" }
      }
    }
    return undefined
  }
  const found = fresh ? ((await fromRegistry()) ?? (await fromEnv())) : ((await fromEnv()) ?? (await fromRegistry()))
  if (found) {
    cachedXaiKey = found
    return found
  }
  const auth = await readOpencodeAuthXaiKey()
  if (auth) {
    cachedXaiKey = { key: auth, source: "opencode-auth" }
    return cachedXaiKey
  }
  throw new Error(XAI_MESSAGES.no_key)
}

const XAI_MESSAGES = {
  no_key:
    "No xAI key found. Set the XAI_API_KEY environment variable (Windows: Start, search \"Edit environment variables for your account\"), or add one with `opencode auth login` for xAI, then try again.",
  rejected: "xAI rejected the key. Check it at console.x.ai, then try again.",
  quota: "xAI says this key is out of credit or over its rate limit. Check billing at console.x.ai.",
  unreachable: "Couldn't reach xAI (api.x.ai). Check your internet connection, then try again.",
  bad_response: "xAI answered, but not with a voice token. Try again in a moment.",
} as const

const GROK_WS_URL = "wss://api.x.ai/v1/realtime"
const GROK_DEFAULT_MODEL = "grok-voice-latest"

type GrokTokenResult = { token: string; url: string; model: string; problem?: string; detail?: string }

/**
 * Mints a short-lived xAI client secret (5 minutes) for one Grok Voice
 * connection. The window authenticates with it; the key stays here.
 * Never throws: an RPC that throws reaches the window as a bare HTTP 500 with
 * no message, so a problem comes back as `problem` + a plain `detail` instead.
 */
async function mintGrokToken(): Promise<GrokTokenResult> {
  const failure = (problem: keyof typeof XAI_MESSAGES, extra = ""): GrokTokenResult => ({
    token: "",
    url: GROK_WS_URL,
    model: GROK_DEFAULT_MODEL,
    problem,
    detail: XAI_MESSAGES[problem] + extra,
  })
  const attempt = async (key: string): Promise<GrokTokenResult | { status: number }> => {
    let response: Response
    try {
      response = await fetch("https://api.x.ai/v1/realtime/client_secrets", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({ expires_after: { seconds: 300 } }),
        signal: AbortSignal.timeout(10_000),
      })
    } catch {
      return failure("unreachable")
    }
    if (!response.ok) return { status: response.status }
    const body = asRecord(await response.json().catch(() => undefined)) ?? {}
    const nested = asRecord(body.client_secret)
    const token =
      typeof body.value === "string"
        ? body.value
        : nested && typeof nested.value === "string"
          ? nested.value
          : typeof body.token === "string"
            ? body.token
            : ""
    return token ? { token, url: GROK_WS_URL, model: GROK_DEFAULT_MODEL } : failure("bad_response")
  }
  const statusFailure = (status: number): GrokTokenResult =>
    status === 401 || status === 403
      ? failure("rejected", ` (HTTP ${status})`)
      : status === 402 || status === 429
        ? failure("quota", ` (HTTP ${status})`)
        : failure("bad_response", ` (HTTP ${status})`)
  let found: { key: string; source: XaiKeySource }
  try {
    found = await readXaiKey()
  } catch {
    return failure("no_key")
  }
  let result = await attempt(found.key)
  if ("status" in result && (result.status === 401 || result.status === 403)) {
    // The cached or inherited key may be stale (changed since this service started): look again, once.
    cachedXaiKey = undefined
    try {
      const again = await readXaiKey(true)
      if (again.key !== found.key) result = await attempt(again.key)
    } catch {
      // Keep the first answer.
    }
  }
  return "status" in result ? statusFailure(result.status) : result
}

/**
 * Mints a single-use Gemini Live token. It is deliberately short-lived and used
 * once: the window connects with it, and the real API key never leaves here.
 */
async function mintGeminiToken(model?: string): Promise<{ token: string; url: string; model: string }> {
  const key = await readGoogleKey()
  const chosen = typeof model === "string" && model.trim() ? model.trim() : GEMINI_DEFAULT_MODEL
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1alpha/auth_tokens?key=${encodeURIComponent(key)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ uses: 1 }),
      signal: AbortSignal.timeout(10_000),
    },
  )
  if (!response.ok) {
    const detail = await response.text().catch(() => "")
    throw new Error(`Gemini refused to mint a token (${response.status}). ${detail.slice(0, 160)}`)
  }
  const body = (await response.json()) as { name?: unknown }
  const token = typeof body.name === "string" ? body.name : ""
  if (!token) throw new Error("Gemini returned no token.")
  return { token, url: GEMINI_WS_URL, model: chosen }
}

export default Plugin.define({
  id: "phonic-voice",
  async setup(ctx) {
    const store = ctx.storage as unknown as StorageLike
    let agentTask: Promise<AgentInfo> | undefined

    const getAgent = (): Promise<AgentInfo> => {
      if (!agentTask) {
        agentTask = (async () => {
          const [key, settings] = await Promise.all([readApiKey(), loadSettings(store)])
          return ensureAgent(store, key, settings)
        })().catch((error: unknown) => {
          agentTask = undefined
          throw error
        })
      }
      return agentTask
    }

    /**
     * The folder the session runs in. The plugin's own location is often the
     * user's home directory, so file tools follow the session instead.
     */
    const workspaceRoot = async (sessionID?: string): Promise<string> => {
      if (sessionID) {
        try {
          const info = (await ctx.session.get({ sessionID })) as
            | { location?: { directory?: string }; data?: { location?: { directory?: string } } }
            | undefined
          const directory = info?.location?.directory ?? info?.data?.location?.directory
          if (typeof directory === "string" && directory) return directory
        } catch {
          // Fall back to the plugin's own location.
        }
      }
      return ctx.location.directory
    }

    // Sentience runs here, on the server; the window only talks to it over RPC.
    const sentienceHost = createSentienceHost()

    await ctx.rpc.register(Phonic, {
      sentience: async (input) => {
        let payload: unknown
        if (input.payload) {
          try {
            payload = JSON.parse(input.payload)
          } catch {
            return { json: JSON.stringify({ error: "The Sentience payload was not valid JSON." }) }
          }
        }
        const answer = await sentienceHost.handle(input.action, payload)
        return { json: JSON.stringify(answer ?? null) }
      },
      token: async (input) => {
        const key = await readApiKey()
        return mintToken(key, tokenTTL(input))
      },
      geminiToken: async (input) => mintGeminiToken(input.model),
      grokToken: async () => mintGrokToken(),
      // Whether an xAI key exists and where it was found; the key never leaves the server.
      grokReady: async () => {
        try {
          const found = await readXaiKey()
          return { key: found.key.length > 0, source: found.source }
        } catch {
          return { key: false, source: "none" }
        }
      },
      // Which engines have a key (booleans only), so the window can say so before a call starts.
      engineReadiness: async () => {
        const has = async (read: () => Promise<unknown>) => {
          try {
            const value = await read()
            if (typeof value === "string") return value.length > 0
            return value !== undefined && value !== null
          } catch {
            return false
          }
        }
        return {
          grok: await has(async () => (await readXaiKey()).key),
          gemini: await has(() => readGoogleKey()),
          phonic: await has(() => readApiKey()),
        }
      },
      // Gemini fallback health: whether the Phonic key file holds a key. The key never leaves.
      geminiFallbackReady: async () => {
        try {
          return { phonicKey: (await readApiKey()).length > 0 }
        } catch {
          return { phonicKey: false }
        }
      },
      agent: async () => {
        const info = await getAgent()
        return {
          agentID: info.agentID,
          agentName: info.agentName,
          voice: info.voice,
          sampleRate: info.sampleRate,
          prompt: SYSTEM_PROMPT,
        }
      },
      settings: async () => loadSettings(store),
      memory: async () => {
        const stored = await store.get(MEMORY_KEY)
        const facts = Array.isArray(stored) ? stored.filter((item) => typeof item === "string") : []
        return { facts: facts.slice(0, 200) }
      },
      saveMemory: async (input) => {
        const facts = Array.isArray(input.facts)
          ? input.facts.filter((item) => typeof item === "string" && item.trim()).slice(0, 200)
          : []
        await store.set(MEMORY_KEY, facts)
        return {}
      },
      journal: async () => {
        const stored = await store.get(JOURNAL_KEY)
        return { text: typeof stored === "string" ? stored.slice(0, 2_000_000) : "" }
      },
      saveJournal: async (input) => {
        const text = typeof input.text === "string" ? input.text.slice(0, 2_000_000) : ""
        await store.set(JOURNAL_KEY, text)
        // A readable roll in Downloads, updated continuously, so a hard crash
        // still leaves a current transcript on disk. Best effort only.
        const project = typeof input.project === "string" ? input.project.trim() : ""
        if (project) {
          try {
            await writeTranscriptRoll(project, text)
          } catch {
            // Downloads may be unavailable; the window keeps its own copy.
          }
        }
        return {}
      },
      callState: async (input) => {
        const dir = typeof input.sessionDir === "string" ? input.sessionDir.trim() : ""
        if (!dir) return { text: "" }
        try {
          const raw = await readFile(join(DOWNLOADS_DIR, `${slugOf(dir)}-call-state.md`), "utf8")
          return { text: raw.slice(0, 4_096) }
        } catch {
          return { text: "" }
        }
      },
      saveSettings: async (input) => {
        const base = await loadSettings(store)
        const settings = normalizeSettings(input, base)
        // Any save from the settings UI is a deliberate Gemini turn-taking choice
        // (the page shows the value in force), so from here on it is honored as is.
        await store.set(SETTINGS_KEY, { ...settings, [GEMINI_TURN_CHOSEN_KEY]: true })
        return {}
      },
      webSearch: async (input) => {
        const query = typeof input.query === "string" ? input.query.trim() : ""
        return { results: await searchWeb(query) }
      },
      webFetch: async (input) => {
        const url = typeof input.url === "string" ? input.url.trim() : ""
        return fetchPage(url)
      },
      listFiles: async (input) =>
        listWorkspace(await workspaceRoot(input.sessionID), input),
      readFile: async (input) =>
        readWorkspaceFile(await workspaceRoot(input.sessionID), input),
      runCommand: async (input) =>
        runWorkspaceCommand(await workspaceRoot(input.sessionID), input),
      screenshot: async (input) => {
        return captureScreen(input.window)
      },
      screenFrame: async (input) => screenFrame(input),
      videoFrames: async (input) =>
        grabFrames(await workspaceRoot(input.sessionID), input),
      audioReport: async (input) =>
        measureAudio(await workspaceRoot(input.sessionID), input),
      transcribe: async (input) =>
        transcribeMedia(await workspaceRoot(input.sessionID), input),
      machine: async (input) => driveMachine(input),
      ui: async (input) => driveUi(input),
      // The call card over other apps was removed on 2026-12-10. These stay so an older window
      // build that still calls them gets an answer; nothing is shown or started.
      widget: async () => ({ ok: true }),
      widgetCommand: async () => ({}),
    })
  },
})

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36"

/** Searches the public web (DuckDuckGo HTML) and returns the top few results. */
async function searchWeb(query: string): Promise<WebResult[]> {
  const clean = query.trim().slice(0, 300)
  if (!clean) return []

  let html: string
  try {
    const response = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(clean)}`, {
      headers: { "user-agent": USER_AGENT, accept: "text/html" },
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) return []
    html = await response.text()
  } catch {
    return []
  }

  const links: Array<{ url: string; title: string }> = []
  const snippets: string[] = []
  const linkRe = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g
  const snippetRe = /<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/g

  let match: RegExpExecArray | null
  while ((match = linkRe.exec(html)) !== null) {
    links.push({ url: cleanSearchUrl(match[1]), title: stripHtml(match[2]) })
  }
  while ((match = snippetRe.exec(html)) !== null) {
    snippets.push(stripHtml(match[1]))
  }

  const results: WebResult[] = []
  for (let i = 0; i < links.length && results.length < 5; i += 1) {
    const title = links[i].title
    if (!title || !links[i].url) continue
    results.push({ title, url: links[i].url, snippet: (snippets[i] ?? "").slice(0, 400) })
  }
  return results
}

/** Fetches one page and returns a readable text excerpt. */
async function fetchPage(input: string): Promise<WebPage> {
  const url = normalizeHttpUrl(input)
  if (!url) throw new Error("That is not a web address I can open.")

  let response: Response
  try {
    response = await fetch(url, {
      headers: { "user-agent": USER_AGENT, accept: "text/html,text/plain" },
      signal: AbortSignal.timeout(12_000),
    })
  } catch {
    throw new Error("Could not reach that page.")
  }
  if (!response.ok) throw new Error(`That page returned ${response.status}.`)

  const html = await response.text()
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  const title = titleMatch ? stripHtml(titleMatch[1]).slice(0, 200) : url

  return { title, url, text: htmlToText(html).slice(0, 4000) }
}

/** Workspace reads and commands are capped so a spoken reply never gets a wall of text. */
const MAX_READ_CHARS = 12_000
const MAX_READ_LINES = 400
const MAX_LIST_ENTRIES = 60
const MAX_COMMAND_OUTPUT = 4_000
const DEFAULT_COMMAND_TIMEOUT_SECONDS = 60

/** Commands that could wipe the machine or take it down are never run. */
const BLOCKED_COMMANDS = [
  /(^|\s)format(\s|$)/i,
  /\bshutdown\b/i,
  /\breboot\b/i,
  /rm\s+-rf\s+[\/\\](\s|$)/i,
  /del\s+\/[sf].*[a-z]:\\/i,
  /rd\s+\/s.*[a-z]:\\/i,
]

/** Resolves a workspace-relative path, or null when it escapes the workspace. */
function insideWorkspace(root: string, target: string): string | null {
  const abs = resolve(root, target)
  const rel = relative(root, abs)
  if (rel.startsWith("..") || isAbsolute(rel)) return null
  return abs
}

/* ------------------------------------------------------------------ *
 * Seeing: screenshots, video frames, audio measurement.
 *
 * All three run through the tools the machine already has — PowerShell for
 * the screen, ffmpeg for media — so the plugin needs no native dependency,
 * and each one returns a file path the window can hand to a vision model.
 * ------------------------------------------------------------------ */

/** Where captures are written. Kept short so the paths stay easy to log. */
const CAPTURE_DIR = join(tmpdir(), "phonic-voice")
const MAX_FRAMES = 12

/** Runs PowerShell with a script on stdin-free encoded command, returning stdout. */
function powershell(script: string, timeoutMs = 20_000): Promise<string> {
  const encoded = Buffer.from(script, "utf16le").toString("base64")
  return new Promise((resolvePromise, reject) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 1_000_000 },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (stderr || error.message || "").trim().slice(0, 300)
          reject(new Error(detail || "PowerShell failed."))
          return
        }
        resolvePromise(stdout ?? "")
      },
    )
  })
}

/**
 * Makes the process DPI-aware before it touches any graphics.
 *
 * Without this, Windows reports a scaled-down virtual screen — 1536x864 on a
 * 1920x1080 display at 125% — and CopyFromScreen produces a stretched, blurry
 * picture. The vision model was being shown that. Per-monitor v2 first, with
 * the older call as a fallback for anything that rejects the newer one.
 */
const DPI_AWARE = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class DpiFix {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public static void Apply() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch {}
    try { SetProcessDPIAware(); } catch {}
  }
}
"@
[DpiFix]::Apply() | Out-Null
`




/** Escapes a path for embedding in a single-quoted PowerShell string. */
function psPath(value: string): string {
  return value.replace(/'/g, "''")
}

/**
 * Captures the screen, or one window whose title contains `window`, as a PNG.
 * A window that cannot be found falls back to the whole screen.
 */
/** Says why a capture failed in the result itself, so the reason survives the RPC boundary. */
function failedShot(message: string): Shot {
  return { path: "", width: 0, height: 0, label: message, left: 0, top: 0 }
}

function failedFrames(message: string): VideoFrames {
  return { path: "", width: 0, height: 0, duration: 0, frames: 0, label: message }
}

function failedAudio(message: string, duration = 0): AudioReport {
  return {
    duration,
    loudness: null,
    peak: null,
    silence: 0,
    clipped: 0,
    hasAudio: false,
    summary: message,
  }
}

async function captureScreen(window?: string): Promise<Shot> {
  try {
    return await captureScreenUnsafe(window)
  } catch (error) {
    return failedShot(error instanceof Error ? error.message : "The screen could not be captured.")
  }
}

/** Captures the screen, or one window whose title contains `window`, as a PNG. */
async function captureScreenUnsafe(window?: string): Promise<Shot> {
  await mkdir(CAPTURE_DIR, { recursive: true })
  const file = join(CAPTURE_DIR, `screen-${Date.now()}.png`)
  const want = typeof window === "string" ? window.trim() : ""

  // A named window still needs PowerShell, because ffmpeg's gdigrab wants an
  // exact title. Everything else uses gdigrab: one short-lived process, no state
  // to get stuck, about half a second.
  if (want) return captureScreenSlow(file, want)

  await new Promise<void>((resolvePromise, reject) => {
    execFile(
      "ffmpeg",
      ["-y", "-v", "error", "-f", "gdigrab", "-i", "desktop", "-frames:v", "1", file],
      { timeout: 20_000, maxBuffer: 1_000_000, windowsHide: true },
      (error, _stdout, stderr) => {
        if (error) {
          reject(new Error(String(stderr || error.message).trim().slice(0, 200) || "The screen could not be captured."))
          return
        }
        resolvePromise()
      },
    )
  })

  const size = await captureSize(file)
  const created = await stat(file)
  if (created.size < 1000) throw new Error("The screen could not be captured.")
  const origin = await virtualOrigin()
  return { path: file, width: size.width, height: size.height, label: "captured the whole screen", left: origin.left, top: origin.top }
}

/** One-shot capture: correct, but pays a process start and a compile every time. */
async function captureScreenSlow(file: string, want: string): Promise<Shot> {
  const script = want
    ? `
${DPI_AWARE}
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Win {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern IntPtr FindWindow(string c, string n);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
"@
$target = Get-Process | Where-Object { $_.MainWindowTitle -like '*${psPath(want)}*' -and $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if ($target) {
  [Win]::SetForegroundWindow($target.MainWindowHandle) | Out-Null
  Start-Sleep -Milliseconds 350
  $r = New-Object Win+RECT
  [Win]::GetWindowRect($target.MainWindowHandle, [ref]$r) | Out-Null
  $w = $r.Right - $r.Left
  $h = $r.Bottom - $r.Top
  if ($w -gt 0 -and $h -gt 0) {
    $bmp = New-Object System.Drawing.Bitmap $w, $h
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($r.Left, $r.Top, 0, 0, $bmp.Size)
    $bmp.Save('${psPath(file)}', [System.Drawing.Imaging.ImageFormat]::Png)
    Write-Output "window:$($w)x$($h)"
    exit 0
  }
}
$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bmp2 = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g2 = [System.Drawing.Graphics]::FromImage($bmp2)
$g2.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp2.Size)
$bmp2.Save('${psPath(file)}', [System.Drawing.Imaging.ImageFormat]::Png)
Write-Output "screen:$($b.Width)x$($b.Height)"
`
    : `
${DPI_AWARE}
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)
$bmp.Save('${psPath(file)}', [System.Drawing.Imaging.ImageFormat]::Png)
Write-Output "screen:$($b.Width)x$($b.Height)"
`

  const stdout = await powershell(script)
  // One token: screen:1536x864 or window:1200x800.
  const size = /(?:screen|window):(\d+)x(\d+)/.exec(stdout.trim())
  const width = size ? Number(size[1]) : 0
  const height = size ? Number(size[2]) : 0
  let created
  try {
    created = await stat(file)
  } catch {
    throw new Error("The screen could not be captured.")
  }
  if (created.size < 1000) throw new Error("The screen could not be captured.")
  const label = want ? `captured window "${want}"` : "captured the whole screen"
  const origin = want ? null : await virtualOrigin()
  // For a named window the picture starts at its own top-left, which is where
  // the pixels were copied from.
  return { path: file, width, height, label, left: origin?.left ?? 0, top: origin?.top ?? 0 }
}

interface Probe {
  duration: number
  width: number
  height: number
  hasAudio: boolean
}

/** Reads a media file's shape with ffprobe. */
function probeMedia(file: string): Promise<Probe> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      "ffprobe",
      [
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        file,
      ],
      { timeout: 30_000, maxBuffer: 2_000_000, windowsHide: true },
      (error, stdout) => {
        if (error) {
          reject(new Error("That file could not be read as audio or video."))
          return
        }
        try {
          const parsed = JSON.parse(stdout) as {
            streams?: Array<{ codec_type?: string; width?: number; height?: number }>
            format?: { duration?: string }
          }
          const streams = parsed.streams ?? []
          const video = streams.find((stream) => stream.codec_type === "video")
          const hasAudio = streams.some((stream) => stream.codec_type === "audio")
          resolvePromise({
            duration: Number(parsed.format?.duration ?? 0) || 0,
            width: video?.width ?? 0,
            height: video?.height ?? 0,
            hasAudio,
          })
        } catch {
          reject(new Error("That file could not be read as audio or video."))
        }
      },
    )
  })
}

/**
 * Pulls `count` frames spread across the video and tiles them into one image,
 * so a single look shows the whole arc instead of one moment.
 */
async function grabFrames(root: string, input: { path: string; count?: number }): Promise<VideoFrames> {
  try {
    return await grabFramesUnsafe(root, input)
  } catch (error) {
    return failedFrames(error instanceof Error ? error.message : "Frames could not be taken.")
  }
}

/** Pulls `count` frames spread across the video and tiles them into one image. */
async function grabFramesUnsafe(root: string, input: { path: string; count?: number }): Promise<VideoFrames> {
  const rel = typeof input.path === "string" ? input.path.trim() : ""
  if (!rel) throw new Error("No video was given.")
  const abs = insideWorkspace(root, rel) ?? (isAbsolute(rel) ? rel : null)
  if (!abs) throw new Error("That file is outside the workspace.")

  await mkdir(CAPTURE_DIR, { recursive: true })
  const probe = await probeMedia(abs)
  if (probe.duration <= 0) throw new Error("That file has no moving picture to look at.")

  const count = clampInteger(input.count ?? 6, 2, MAX_FRAMES)
  const out = join(CAPTURE_DIR, `frames-${Date.now()}.png`)
  // fps=count/duration spreads the grabs evenly; tile lays them in one row of
  // pairs so a phone-width image still shows every frame.
  const fps = Math.max(0.01, count / probe.duration)
  const filter =
    `fps=${fps.toFixed(4)},scale=560:-2,tile=${count > 4 ? 2 : 1}x${count > 4 ? Math.ceil(count / 2) : count}`

  await new Promise<void>((resolvePromise, reject) => {
    execFile(
      "ffmpeg",
      ["-y", "-v", "error", "-i", abs, "-vf", filter, "-frames:v", "1", out],
      { timeout: 60_000, maxBuffer: 1_000_000, windowsHide: true },
      (error, _stdout, stderr) => {
        if (error) {
          reject(new Error(String(stderr || error.message).trim().slice(0, 300) || "Frames could not be taken."))
          return
        }
        resolvePromise()
      },
    )
  })

  const shot = await captureSize(out)
  return {
    path: out,
    width: shot.width,
    height: shot.height,
    duration: probe.duration,
    frames: count,
    label: `${count} frames from a ${probe.duration.toFixed(1)} second video`,
  }
}

/** Width and height of an image file, from its header. */
async function captureSize(file: string): Promise<{ width: number; height: number }> {
  const handle = await open(file, "r")
  try {
    const buffer = Buffer.alloc(24)
    await handle.read(buffer, 0, 24, 0)
    // PNG: 8-byte signature, then the IHDR length/type, then width and height.
    const width = buffer.readUInt32BE(16)
    const height = buffer.readUInt32BE(20)
    return { width, height }
  } catch {
    return { width: 0, height: 0 }
  } finally {
    await handle.close()
  }
}

/**
 * Measures a media file's audio with ffmpeg's own meters: integrated loudness,
 * true peak, how much of it is silent, and whether it clips. These are numbers
 * the developer can act on, unlike "it sounds fine to me".
 */
async function measureAudio(root: string, input: { path: string }): Promise<AudioReport> {
  try {
    return await measureAudioUnsafe(root, input)
  } catch (error) {
    return failedAudio(error instanceof Error ? error.message : "That file's audio could not be measured.")
  }
}

async function measureAudioUnsafe(root: string, input: { path: string }): Promise<AudioReport> {
  const rel = typeof input.path === "string" ? input.path.trim() : ""
  if (!rel) throw new Error("No file was given.")
  const abs = insideWorkspace(root, rel) ?? (isAbsolute(rel) ? rel : null)
  if (!abs) throw new Error("That file is outside the workspace.")

  const probe = await probeMedia(abs)
  if (!probe.hasAudio) {
    return {
      duration: probe.duration,
      loudness: null,
      peak: null,
      silence: 0,
      clipped: 0,
      hasAudio: false,
      summary: "That video has no audio track at all.",
    }
  }

  const stderr = await new Promise<string>((resolvePromise, reject) => {
    execFile(
      "ffmpeg",
      [
        "-hide_banner",
        "-nostats",
        "-i",
        abs,
        "-af",
        "ebur128=peak=true,silencedetect=noise=-45dB:d=1,astats=metadata=1:reset=0",
        "-f",
        "null",
        "-",
      ],
      { timeout: 120_000, maxBuffer: 8_000_000, windowsHide: true },
      (error, _stdout, err) => {
        // ffmpeg exits non-zero on a truncated file but still reports meters.
        const text = String(err ?? "")
        if (!text) {
          reject(new Error("That file's audio could not be measured."))
          return
        }
        resolvePromise(text)
      },
    )
  })

  const loudness = matchNumber(stderr, /I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/)
  const peak = matchNumber(stderr, /Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/)
  const flat = stderr.match(/Flat factor:\s*(\d+(?:\.\d+)?)/)
  const silenceMatches = [...stderr.matchAll(/silence_duration:\s*(\d+(?:\.\d+)?)/g)].map((match) =>
    Number(match[1]),
  )
  const silence = silenceMatches.reduce((total, value) => total + value, 0)
  // A flat factor near the ceiling means samples are hitting full scale.
  const clipped = flat && Number(flat[1]) > 4 ? probe.duration : 0

  const parts: string[] = []
  parts.push(`${probe.duration.toFixed(1)} seconds long`)
  if (loudness !== null) parts.push(`loudness ${loudness.toFixed(1)} LUFS`)
  if (peak !== null) parts.push(`peak ${peak.toFixed(1)} dBFS`)
  if (silence > 0.5) parts.push(`${silence.toFixed(1)} seconds of silence`)
  if (clipped > 0) parts.push("the audio is clipping")
  if (loudness !== null && loudness < -24) parts.push("which is quiet for speech")

  return {
    duration: probe.duration,
    loudness,
    peak,
    silence,
    clipped,
    hasAudio: true,
    summary: `Audio is ${parts.join(", ")}.`,
  }
}

function matchNumber(text: string, pattern: RegExp): number | null {
  // ffmpeg prints a running line every 100 ms, so the summary is the LAST one.
  let value: number | null = null
  const global = new RegExp(pattern.source, "g")
  for (const match of text.matchAll(global)) {
    const parsed = Number(match[1])
    if (Number.isFinite(parsed)) value = parsed
  }
  return value
}

/**
 * Drives the machine through PowerShell's own input APIs. Deliberately small:
 * click a point, type, press a key combination, bring a window forward, scroll.
 * Nothing here can delete anything, and every action is a single step.
 */
async function driveMachine(input: {
  action: "click" | "hold" | "type" | "key" | "focus" | "scroll"
  x?: number
  y?: number
  text?: string
  key?: string
  window?: string
  amount?: number
  count?: number
  holdMs?: number
}): Promise<{ ok: boolean; note: string }> {
  try {
    return await driveMachineUnsafe(input)
  } catch (error) {
    // A refused action is an answer, not a crash: the reason has to reach the
    // voice agent, so it says it out loud instead of failing silently.
    return { ok: false, note: error instanceof Error ? error.message : "That did not work." }
  }
}

async function driveMachineUnsafe(input: {
  action: "click" | "hold" | "type" | "key" | "focus" | "scroll"
  x?: number
  y?: number
  text?: string
  key?: string
  window?: string
  amount?: number
  count?: number
  holdMs?: number
}): Promise<{ ok: boolean; note: string }> {
  const api = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Inp {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, int d, IntPtr e);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  public static void Click() {
    mouse_event(0x0002, 0, 0, 0, IntPtr.Zero);
    mouse_event(0x0004, 0, 0, 0, IntPtr.Zero);
  }
  public static void Down() { mouse_event(0x0002, 0, 0, 0, IntPtr.Zero); }
  public static void Up() { mouse_event(0x0004, 0, 0, 0, IntPtr.Zero); }
  public static void Scroll(int amount) { mouse_event(0x0800, 0, 0, amount, IntPtr.Zero); }
  public static void Focus(IntPtr h) {
    uint pid; uint target = GetWindowThreadProcessId(h, out pid);
    uint current = GetCurrentThreadId();
    AttachThreadInput(current, target, true);
    SetForegroundWindow(h);
    AttachThreadInput(current, target, false);
  }
}
"@
`

  if (input.action === "focus") {
    const want = (input.window ?? "").trim()
    if (!want) throw new Error("No window was named.")
    const stdout = await powershell(`${api}
$t = Get-Process | Where-Object { $_.MainWindowTitle -like '*${psPath(want)}*' -and $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $t) { Write-Output "missing"; exit 0 }
$h = $t.MainWindowHandle
[Inp]::Focus($h) | Out-Null
Start-Sleep -Milliseconds 250
if ([Inp]::GetForegroundWindow() -eq $h) { Write-Output ("focused:" + $t.MainWindowTitle); exit 0 }
# Windows refuses to let a background process take the front. A click on the
# window's own title bar is allowed, but only if that point really belongs to it.
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$w = [System.Windows.Automation.AutomationElement]::FromHandle($h)
$r = $w.Current.BoundingRectangle
$x = [int]($r.Left + $r.Width / 2)
$y = [int]($r.Top + 12)
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$at = [System.Windows.Automation.AutomationElement]::FromPoint((New-Object System.Windows.Point($x, $y)))
$mine = ($w.GetRuntimeId() -join ',')
$hits = $false
while ($null -ne $at) {
  if (($at.GetRuntimeId() -join ',') -eq $mine) { $hits = $true; break }
  $at = $walker.GetParent($at)
}
if (-not $hits) { Write-Output ("blocked:" + $t.MainWindowTitle); exit 0 }
[Inp]::SetCursorPos($x, $y) | Out-Null
Start-Sleep -Milliseconds 80
[Inp]::Click()
Start-Sleep -Milliseconds 250
if ([Inp]::GetForegroundWindow() -eq $h) { Write-Output ("clicked:" + $t.MainWindowTitle) } else { Write-Output ("failed:" + $t.MainWindowTitle) }
`)
    const line = stdout.trim()
    const short = (text: string) => text.slice(0, 80)
    if (line === "missing" || line === "") return { ok: false, note: `No window matched "${want}".` }
    if (line.startsWith("focused:")) return { ok: true, note: `Brought "${short(line.slice(8))}" to the front.` }
    if (line.startsWith("clicked:")) return { ok: true, note: `Clicked the title bar of "${short(line.slice(8))}" to bring it forward.` }
    if (line.startsWith("blocked:")) {
      return { ok: false, note: `"${short(line.slice(8))}" is covered by another window, so it was not clicked.` }
    }
    return { ok: false, note: `"${short(line.replace(/^\w+:/, ""))}" did not come to the front.` }
  }

  if (input.action === "click") {
    const x = Math.round(Number(input.x ?? -1))
    const y = Math.round(Number(input.y ?? -1))
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
      throw new Error("A click needs a point on screen.")
    }
    const count = clampInteger(input.count ?? 1, 1, 2)
    await powershell(`${api}
[Inp]::SetCursorPos(${x}, ${y}) | Out-Null
Start-Sleep -Milliseconds 80
${count === 2 ? "[Inp]::Click(); Start-Sleep -Milliseconds 90; [Inp]::Click()" : "[Inp]::Click()"}
Write-Output "clicked"
`)
    return { ok: true, note: count === 2 ? `Double-clicked at ${x}, ${y}.` : `Clicked at ${x}, ${y}.` }
  }

  if (input.action === "hold") {
    const x = Math.round(Number(input.x ?? -1))
    const y = Math.round(Number(input.y ?? -1))
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
      throw new Error("A hold needs a point on screen.")
    }
    // Long press: button down, wait, button up. Browsers use this for context
    // menus on touch pages, and some apps for drag handles.
    const ms = clampInteger(input.holdMs ?? 600, 100, 5000)
    await powershell(`${api}
[Inp]::SetCursorPos(${x}, ${y}) | Out-Null
Start-Sleep -Milliseconds 80
[Inp]::Down()
Start-Sleep -Milliseconds ${ms}
[Inp]::Up()
Write-Output "held"
`)
    return { ok: true, note: `Held at ${x}, ${y} for ${ms} ms.` }
  }

  if (input.action === "scroll") {
    const amount = clampInteger(input.amount ?? -3, -20, 20)
    await powershell(`${api}
[Inp]::Scroll(${amount * 120})
Write-Output "scrolled"
`)
    return { ok: true, note: `Scrolled ${amount > 0 ? "up" : "down"}.` }
  }

  if (input.action === "type") {
    const text = typeof input.text === "string" ? input.text : ""
    if (!text) throw new Error("There was nothing to type.")
    // SendKeys treats these as control characters; escape them so the literal
    // text arrives instead of triggering shortcuts.
    const escaped = text.replace(/[+^%~(){}[\]]/g, (char) => `{${char}}`).replace(/\r?\n/g, "{ENTER}")
    const payload = Buffer.from(escaped, "utf8").toString("base64")
    await powershell(`${api}
$text = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${payload}'))
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait($text)
Write-Output "typed"
`)
    return { ok: true, note: `Typed ${text.length} characters.` }
  }

  const combo = typeof input.key === "string" ? input.key.trim() : ""
  if (!combo) throw new Error("No key was given.")
  const keys = combo.split("+").map((part) => part.trim().toUpperCase())
  const keyPattern = /^(CTRL|ALT|SHIFT|WIN|F\d{1,2}|ENTER|TAB|ESC|SPACE|BACKSPACE|DELETE|UP|DOWN|LEFT|RIGHT|HOME|END|PAGEDOWN|PAGEUP|[A-Z0-9])$/
  if (!keys.every((key) => keyPattern.test(key))) {
    throw new Error("That key combination is not allowed.")
  }
  const chord = keys.map((key) => (key.length === 1 ? key.toLowerCase() : `{${key}}`)).join("")
  await powershell(`${api}
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait('${psPath(chord)}')
Write-Output "pressed"
`)
  return { ok: true, note: `Pressed ${keys.join(" plus ")}.` }
}

async function listWorkspace(root: string, input: { path?: string; limit?: number }): Promise<DirListing> {
  const rel = typeof input.path === "string" ? input.path.trim() : ""
  const dir = insideWorkspace(root, rel)
  if (!dir) return { path: rel, entries: [], note: "That path is outside the workspace." }

  const limit = clampInteger(input.limit ?? MAX_LIST_ENTRIES, 1, 200)

  let found
  try {
    found = await readdir(dir, { withFileTypes: true })
  } catch {
    return { path: rel || ".", entries: [], note: "That folder could not be opened." }
  }

  const entries = found
    .filter((entry) => entry.name !== "node_modules" && entry.name !== ".git")
    .map((entry) => ({
      name: entry.name,
      kind: entry.isDirectory() ? "dir" : "file",
      size: 0,
    }))
    .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1))

  const cut = entries.length > limit
  const listing: DirListing = { path: rel || ".", entries: entries.slice(0, limit) }
  if (cut) listing.note = `Showing ${limit} of ${entries.length} entries.`
  return listing
}

async function readWorkspaceFile(
  root: string,
  input: { path: string; fromLine?: number; maxLines?: number },
): Promise<FileText> {
  const rel = typeof input.path === "string" ? input.path.trim() : ""
  const abs = insideWorkspace(root, rel)
  if (!abs) throw new Error("That path is outside the workspace.")

  let info
  try {
    info = await stat(abs)
  } catch {
    throw new Error("That file was not found.")
  }
  if (info.isDirectory()) return { path: rel, text: "(this is a folder, not a file)", lines: 0, truncated: false }
  if (info.size > 2_000_000) throw new Error("That file is too big to read out loud.")

  const raw = await readFile(abs, "utf8")
  if (raw.includes("\u0000")) return { path: rel, text: "(binary file)", lines: 0, truncated: false }

  const all = raw.split(/\r?\n/)
  const from = clampInteger(input.fromLine ?? 1, 1, Math.max(1, all.length))
  const max = clampInteger(input.maxLines ?? 200, 1, MAX_READ_LINES)
  const slice = all.slice(from - 1, from - 1 + max)
  let text = slice.join("\n")
  let truncated = from - 1 + max < all.length
  if (text.length > MAX_READ_CHARS) {
    text = text.slice(0, MAX_READ_CHARS)
    truncated = true
  }
  return { path: rel, text, lines: all.length, truncated }
}

function runWorkspaceCommand(
  root: string,
  input: { command: string; timeoutSeconds?: number },
): Promise<CommandRun> {
  const command = typeof input.command === "string" ? input.command.trim() : ""
  if (!command) return Promise.reject(new Error("No command was given."))
  if (BLOCKED_COMMANDS.some((pattern) => pattern.test(command))) {
    return Promise.reject(new Error("That command is blocked because it could damage the machine."))
  }

  const timeout = clampInteger(input.timeoutSeconds ?? DEFAULT_COMMAND_TIMEOUT_SECONDS, 1, 180) * 1000

  return new Promise<CommandRun>((done) => {
    exec(
      command,
      { cwd: root, timeout, maxBuffer: 2_000_000, windowsHide: true },
      (error, stdout, stderr) => {
        const timedOut = Boolean(error && (error as { killed?: boolean }).killed)
        const code = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1) : 0
        let output = `${stdout ?? ""}${stderr ?? ""}`.trim()
        if (!output) output = error && error.message ? error.message : "(no output)"
        if (output.length > MAX_COMMAND_OUTPUT) output = `${output.slice(0, MAX_COMMAND_OUTPUT)}\n…(cut)`
        done({ command, output, exitCode: code, timedOut })
      },
    )
  })
}

function cleanSearchUrl(href: string): string {
  let url = decodeEntities(href)
  const redirect = /[?&]uddg=([^&]+)/.exec(url)
  if (redirect) {
    try {
      url = decodeURIComponent(redirect[1])
    } catch {
      // Keep the original link.
    }
  }
  if (url.startsWith("//")) url = `https:${url}`
  return url
}

function normalizeHttpUrl(input: string): string | undefined {
  let value = input.trim()
  if (!value) return undefined
  if (!/^https?:\/\//i.test(value)) value = `https://${value}`
  try {
    const url = new URL(value)
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
    return url.toString()
  } catch {
    return undefined
  }
}

function htmlToText(html: string): string {
  const withoutBlocks = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<\/(p|div|section|article|li|tr|h[1-6]|br)>/gi, "\n")
  return decodeEntities(withoutBlocks.replace(/<[^>]*>/g, " "))
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim()
}

function stripHtml(value: string): string {
  return decodeEntities(value.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim()
}

function decodeEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
}

async function readApiKey(): Promise<string> {
  let raw: string
  try {
    raw = await readFile(KEY_PATH, "utf8")
  } catch {
    throw new Error(`Phonic API key file not found. Save the key as one line in ${KEY_PATH}.`)
  }

  const key = raw.trim()
  if (!key) {
    throw new Error(`Phonic API key file is empty. Save the key as one line in ${KEY_PATH}.`)
  }
  return key
}

async function mintToken(
  key: string,
  ttlSeconds?: number,
): Promise<{ token: string; expiresAt: string }> {
  const ttl = clampInteger(ttlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS, 60, 3600)
  const data = await phonicPost(key, "/auth/session_token", { ttl_seconds: ttl })
  const record = asRecord(data)

  const token = typeof record?.session_token === "string" ? record.session_token : ""
  if (!token) throw new Error("Phonic did not return a session token.")

  const expiresAt =
    typeof record?.expires_at === "string"
      ? record.expires_at
      : new Date(Date.now() + ttl * 1000).toISOString()

  return { token, expiresAt }
}

async function ensureAgent(
  store: StorageLike,
  key: string,
  settings: VoiceSettings,
): Promise<AgentInfo> {
  const stored = parseAgent(await store.get(AGENT_KEY))
  if (stored) {
    // Older agents predate web search and the routing prompt; update in place.
    if ((stored.promptVersion ?? 0) < PROMPT_VERSION) {
      try {
        await updateAgent(key, stored.agentName)
      } catch (error) {
        // A failed update must not block the call; try again next time.
        console.error("[phonic-voice] agent update failed:", error instanceof Error ? error.message : error)
        return stored
      }
      return persistAgent(store, stored.agentID, stored.agentName, stored.voice, PROMPT_VERSION)
    }
    return stored
  }

  const existing = await findAgentByName(key, AGENT_NAME)
  if (existing) {
    return persistAgent(store, existing.id, existing.name, existing.voice ?? settings.voice)
  }

  const data = await phonicPost(key, agentsPath(), agentCreatePayload(settings))
  const created = unwrapAgent(data)
  if (!created) throw new Error("Phonic created an agent but did not return its id.")

  return persistAgent(store, created.id, created.name, created.voice ?? settings.voice)
}

/** Pushes the current prompt and built-in tools onto an existing agent. */
async function updateAgent(key: string, nameOrId: string): Promise<void> {
  await phonicPatch(key, `/agents/${encodeURIComponent(nameOrId)}?project=${encodeURIComponent(AGENT_PROJECT)}`, {
    system_prompt: SYSTEM_PROMPT,
    tools: AGENT_TOOLS,
  })
}

async function persistAgent(
  store: StorageLike,
  agentID: string,
  agentName: string,
  voice: string,
  promptVersion = PROMPT_VERSION,
): Promise<AgentInfo> {
  const agent: AgentInfo = {
    agentID,
    agentName,
    voice,
    sampleRate: SAMPLE_RATE,
    promptVersion,
  }
  await store.set(AGENT_KEY, agent)
  return agent
}

async function findAgentByName(key: string, name: string): Promise<ListedAgent | undefined> {
  const data = await phonicGet(key, agentsPath())
  const agents = asRecord(data)?.agents
  if (!Array.isArray(agents)) return undefined

  for (const item of agents) {
    const record = asRecord(item)
    if (!record || typeof record.id !== "string" || !record.id) continue
    if (typeof record.name !== "string" || record.name !== name) continue
    return {
      id: record.id,
      name: record.name,
      voice: typeof record.voice_id === "string" ? record.voice_id : undefined,
    }
  }
  return undefined
}

function unwrapAgent(data: unknown): ListedAgent | undefined {
  const root = asRecord(data)
  if (!root) return undefined
  const agent = asRecord(root.agent) ?? root
  if (!agent || typeof agent.id !== "string" || !agent.id) return undefined

  return {
    id: agent.id,
    name: typeof agent.name === "string" && agent.name ? agent.name : AGENT_NAME,
    voice: typeof agent.voice_id === "string" ? agent.voice_id : undefined,
  }
}

function agentCreatePayload(settings: VoiceSettings): AgentCreatePayload {
  return {
    name: AGENT_NAME,
    slug: AGENT_NAME,
    model: AGENT_MODEL,
    voice_id: settings.voice,
    audio_format: AGENT_AUDIO_FORMAT,
    audio_speed: phonicSpeed(settings.speed),
    default_language: settings.language,
    multilingual_mode: "request",
    generate_welcome_message: false,
    is_welcome_message_interruptible: true,
    welcome_message: "Voice connected. What are we working on?",
    system_prompt: SYSTEM_PROMPT,
    // Built-in tools only; the call tools are inline WebSocket tools sent per conversation.
    tools: AGENT_TOOLS,
    no_input_poke_sec: 120,
    no_input_poke_text: "Are you still there?",
    // Phonic's own bounds are 30..3600, and zero is rejected, so an hour is the
    // closest thing to "never". The call then lasts until either side ends it.
    no_input_end_conversation_sec: 3600,
    max_conversation_duration_sec: 7200,
    detect_voicemail_tone: false,
    turn_taking: "standard",
    intelligence_level: "standard",
    input_modality: "speech",
    output_modality: "speech",
    phone_number: null,
  }
}

async function loadSettings(store: StorageLike): Promise<VoiceSettings> {
  const raw = await store.get(SETTINGS_KEY)
  const stored = parseSettings(raw)
  if (asRecord(raw)?.[GEMINI_TURN_CHOSEN_KEY] !== true) {
    // Saved before Gemini push-to-talk existed: the hands-free value was the old default, not a pick.
    delete stored.geminiTurnTaking
  }
  const agent = parseAgent(await store.get(AGENT_KEY))
  const agentID = agent?.agentID ?? stored.agentID

  return {
    voice: stored.voice ?? agent?.voice ?? DEFAULT_SETTINGS.voice,
    speed: stored.speed ?? DEFAULT_SETTINGS.speed,
    language: stored.language ?? DEFAULT_SETTINGS.language,
    maxMinutes: stored.maxMinutes ?? DEFAULT_SETTINGS.maxMinutes,
    engine: stored.engine ?? DEFAULT_SETTINGS.engine ?? "gemini",
    shareScreen: stored.shareScreen ?? DEFAULT_SETTINGS.shareScreen ?? false,
    thinking: stored.thinking ?? DEFAULT_SETTINGS.thinking ?? "minimal",
    search: stored.search ?? DEFAULT_SETTINGS.search ?? false,
    geminiVoice: stored.geminiVoice ?? DEFAULT_SETTINGS.geminiVoice ?? "Puck",
    geminiTurnTaking: stored.geminiTurnTaking ?? DEFAULT_SETTINGS.geminiTurnTaking ?? "ptt",
    geminiIdleMinutes: stored.geminiIdleMinutes ?? 3,
    grokTurnMode: stored.grokTurnMode ?? "ptt",
    grokVoice: stored.grokVoice ?? "eve",
    pttKey: stored.pttKey ?? "Space",
    grokIdleMinutes: stored.grokIdleMinutes ?? 3,
    fallbackToPhonic: stored.fallbackToPhonic ?? DEFAULT_SETTINGS.fallbackToPhonic ?? false,
    widgetOverlay: stored.widgetOverlay ?? DEFAULT_SETTINGS.widgetOverlay ?? true,
    followAlong: stored.followAlong ?? DEFAULT_SETTINGS.followAlong ?? true,
    autoSaveCallState: stored.autoSaveCallState ?? DEFAULT_SETTINGS.autoSaveCallState ?? true,
    ...(agentID ? { agentID } : {}),
  }
}

function normalizeSettings(input: unknown, base: VoiceSettings): VoiceSettings {
  const record = asRecord(input)
  const agentID = normalizeAgentID(record?.agentID) ?? base.agentID

  return {
    voice: normalizeVoice(record?.voice) ?? base.voice,
    speed: normalizeSpeed(record?.speed) ?? base.speed,
    language: normalizeLanguage(record?.language) ?? base.language,
    maxMinutes: normalizeMaxMinutes(record?.maxMinutes) ?? base.maxMinutes,
    engine: normalizeEngine(record?.engine) ?? base.engine ?? "gemini",
    shareScreen: typeof record?.shareScreen === "boolean" ? record.shareScreen : (base.shareScreen ?? false),
    thinking: normalizeThinking(record?.thinking) ?? base.thinking ?? "minimal",
    search: typeof record?.search === "boolean" ? record.search : (base.search ?? false),
    geminiVoice: normalizeGeminiVoice(record?.geminiVoice) ?? base.geminiVoice ?? "Puck",
    geminiTurnTaking: normalizeTurnTaking(record?.geminiTurnTaking) ?? base.geminiTurnTaking ?? "ptt",
    geminiIdleMinutes: normalizeIdleMinutes(record?.geminiIdleMinutes) ?? base.geminiIdleMinutes ?? 3,
    grokTurnMode: normalizeGrokTurnMode(record?.grokTurnMode) ?? base.grokTurnMode ?? "ptt",
    grokVoice: normalizeGrokVoice(record?.grokVoice) ?? base.grokVoice ?? "eve",
    pttKey: normalizePttKey(record?.pttKey) ?? base.pttKey ?? "Space",
    grokIdleMinutes: normalizeIdleMinutes(record?.grokIdleMinutes) ?? base.grokIdleMinutes ?? 3,
    fallbackToPhonic:
      typeof record?.fallbackToPhonic === "boolean" ? record.fallbackToPhonic : (base.fallbackToPhonic ?? false),
    widgetOverlay: typeof record?.widgetOverlay === "boolean" ? record.widgetOverlay : (base.widgetOverlay ?? true),
    followAlong: typeof record?.followAlong === "boolean" ? record.followAlong : (base.followAlong ?? true),
    autoSaveCallState:
      typeof record?.autoSaveCallState === "boolean"
        ? record.autoSaveCallState
        : (base.autoSaveCallState ?? true),
    ...(agentID ? { agentID } : {}),
  }
}

/** The four levels Gemini 4 Live accepts; anything else means "do not think". */
function normalizeThinking(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const clean = value.trim().toLowerCase()
  if (clean === "minimal" || clean === "low" || clean === "medium" || clean === "high") return clean
  return undefined
}

/** Prebuilt Gemini voices worth offering; unknown names fall back to Puck. */
const GEMINI_VOICES = new Set([
  "Puck", "Charon", "Kore", "Fenrir", "Aoede", "Leda", "Orus", "Zephyr", "Achernar",
])

function normalizeGeminiVoice(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const clean = value.trim()
  return GEMINI_VOICES.has(clean) ? clean : undefined
}

/** Gemini turn-taking: "ptt" (push-to-talk, default), "patient" or "snappy" (hands-free); anything else is left unset. */
function normalizeTurnTaking(value: unknown): "patient" | "snappy" | "ptt" | undefined {
  if (typeof value !== "string") return undefined
  const clean = value.trim().toLowerCase()
  // "ptt" is Gemini push-to-talk (hold to talk, like Grok).
  if (clean === "patient" || clean === "snappy" || clean === "ptt") return clean
  return undefined
}

/** Three engines exist; anything else is left unset so the default engine applies. */
function normalizeEngine(value: unknown): "phonic" | "gemini" | "grok" | undefined {
  if (typeof value !== "string") return undefined
  const clean = value.trim().toLowerCase()
  if (clean === "gemini") return "gemini"
  if (clean === "phonic") return "phonic"
  if (clean === "grok") return "grok"
  return undefined
}

/** Grok turn mode: "ptt" (hold to talk, default) or "vad" (server turn detection). */
function normalizeGrokTurnMode(value: unknown): "ptt" | "vad" | undefined {
  if (typeof value !== "string") return undefined
  const clean = value.trim().toLowerCase()
  if (clean === "ptt" || clean === "vad") return clean
  return undefined
}

/** A Grok voice id: lowercase letters, digits, dashes or underscores (custom voice ids too). */
function normalizeGrokVoice(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const clean = value.trim().toLowerCase()
  return /^[a-z0-9_-]{1,64}$/.test(clean) ? clean : undefined
}

/** Idle minutes before a Grok push-to-talk call hangs up its socket: 0 (never) to 30. */
function normalizeIdleMinutes(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  return Math.min(30, Math.max(0, Math.round(value * 2) / 2))
}

/** A KeyboardEvent.code such as "Space", "F8" or "KeyT". */
function normalizePttKey(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const clean = value.trim()
  return /^[A-Za-z0-9]{1,24}$/.test(clean) ? clean : undefined
}

function parseSettings(value: unknown): Partial<VoiceSettings> {
  const record = asRecord(value)
  if (!record) return {}

  const settings: Partial<VoiceSettings> = {}
  const voice = normalizeVoice(record.voice)
  const speed = normalizeSpeed(record.speed)
  const language = normalizeLanguage(record.language)
  const maxMinutes = normalizeMaxMinutes(record.maxMinutes)
  const agentID = normalizeAgentID(record.agentID)

  if (voice) settings.voice = voice
  if (speed !== undefined) settings.speed = speed
  if (language) settings.language = language
  if (maxMinutes !== undefined) settings.maxMinutes = maxMinutes
  const engine = normalizeEngine(record.engine)
  if (engine) settings.engine = engine
  if (typeof record.shareScreen === "boolean") settings.shareScreen = record.shareScreen
  const thinking = normalizeThinking(record.thinking)
  if (thinking) settings.thinking = thinking
  if (typeof record.search === "boolean") settings.search = record.search
  const geminiVoice = normalizeGeminiVoice(record.geminiVoice)
  if (geminiVoice) settings.geminiVoice = geminiVoice
  const geminiTurnTaking = normalizeTurnTaking(record.geminiTurnTaking)
  if (geminiTurnTaking) settings.geminiTurnTaking = geminiTurnTaking
  const grokTurnMode = normalizeGrokTurnMode(record.grokTurnMode)
  if (grokTurnMode) settings.grokTurnMode = grokTurnMode
  const grokVoice = normalizeGrokVoice(record.grokVoice)
  if (grokVoice) settings.grokVoice = grokVoice
  const pttKey = normalizePttKey(record.pttKey)
  if (pttKey) settings.pttKey = pttKey
  const grokIdleMinutes = normalizeIdleMinutes(record.grokIdleMinutes)
  if (grokIdleMinutes !== undefined) settings.grokIdleMinutes = grokIdleMinutes
  const geminiIdleMinutes = normalizeIdleMinutes(record.geminiIdleMinutes)
  if (geminiIdleMinutes !== undefined) settings.geminiIdleMinutes = geminiIdleMinutes
  if (typeof record.fallbackToPhonic === "boolean") settings.fallbackToPhonic = record.fallbackToPhonic
  if (typeof record.widgetOverlay === "boolean") settings.widgetOverlay = record.widgetOverlay
  if (typeof record.followAlong === "boolean") settings.followAlong = record.followAlong
  if (typeof record.autoSaveCallState === "boolean") settings.autoSaveCallState = record.autoSaveCallState
  if (agentID) settings.agentID = agentID
  return settings
}

function parseAgent(value: unknown): AgentInfo | undefined {
  if (typeof value === "string" && value) {
    return {
      agentID: value,
      agentName: AGENT_NAME,
      voice: DEFAULT_SETTINGS.voice,
      sampleRate: SAMPLE_RATE,
      promptVersion: 0,
    }
  }

  const record = asRecord(value)
  if (!record || typeof record.agentID !== "string" || !record.agentID) return undefined

  return {
    agentID: record.agentID,
    agentName:
      typeof record.agentName === "string" && record.agentName ? record.agentName : AGENT_NAME,
    voice: normalizeVoice(record.voice) ?? DEFAULT_SETTINGS.voice,
    sampleRate:
      typeof record.sampleRate === "number" && Number.isFinite(record.sampleRate)
        ? record.sampleRate
        : SAMPLE_RATE,
    promptVersion:
      typeof record.promptVersion === "number" && Number.isFinite(record.promptVersion)
        ? record.promptVersion
        : 0,
  }
}

function tokenTTL(input: unknown): number | undefined {
  const record = asRecord(input)
  return typeof record?.ttlSeconds === "number" && Number.isFinite(record.ttlSeconds)
    ? record.ttlSeconds
    : undefined
}

function agentsPath(): string {
  return `/agents?project=${encodeURIComponent(AGENT_PROJECT)}`
}

/**
 * Mirrors the newest calls into `Downloads/voice-call-log/<project>.md` as
 * plain markdown. The window already sends valid JSON (the newest ten calls),
 * so a malformed payload is simply skipped rather than written.
 */
async function writeTranscriptRoll(project: string, text: string): Promise<void> {
  if (!text) return
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return
  }
  if (!Array.isArray(parsed)) return
  const markdown = transcriptRollMarkdown(parsed as JournalCall[], project)
  if (!markdown) return
  const directory = join(DOWNLOADS_DIR, "voice-call-log")
  await mkdir(directory, { recursive: true })
  const path = join(directory, `${slugOf(project)}.md`)
  // Write then rename, so a crash mid-write never leaves a half file.
  const temporary = `${path}.tmp`
  await writeFile(temporary, markdown, "utf8")
  await rename(temporary, path)
}

async function phonicGet(key: string, path: string): Promise<unknown> {
  return phonicRequest(key, "GET", path)
}

async function phonicPost(key: string, path: string, body: unknown): Promise<unknown> {
  return phonicRequest(key, "POST", path, body)
}

async function phonicPatch(key: string, path: string, body: unknown): Promise<unknown> {
  return phonicRequest(key, "PATCH", path, body)
}

async function phonicRequest(
  key: string,
  method: "GET" | "POST" | "PATCH",
  path: string,
  body?: unknown,
): Promise<unknown> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${key}`,
  }
  if (body !== undefined) headers["content-type"] = "application/json"

  let response: Response
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  } catch {
    throw new Error("Could not reach Phonic. Check this machine's network connection and try again.")
  }

  const raw = await response.text()
  const data = raw ? parseJson(raw) : undefined

  if (!response.ok) {
    const detail = phonicErrorMessage(data) ?? "Phonic returned an unexpected response."
    throw new Error(redact(`Phonic request failed (${response.status}): ${detail}`, key))
  }

  return data
}

function phonicErrorMessage(data: unknown): string | undefined {
  const record = asRecord(data)
  if (!record) return undefined

  const error = asRecord(record.error)
  if (typeof error?.message === "string") return error.message
  if (typeof record.message === "string") return record.message

  const params = asRecord(record.param_errors)
  if (params) {
    for (const [name, value] of Object.entries(params)) {
      if (typeof value === "string") return `${name}: ${value}`
    }
  }
  return undefined
}

function redact(message: string, key: string): string {
  let safe = key ? message.split(key).join("[redacted]") : message
  safe = safe.replace(/ph_[A-Za-z0-9._-]{6,}/g, "[redacted]")
  return safe.slice(0, 500)
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

function normalizeVoice(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const voice = value.trim()
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(voice) ? voice : undefined
}

function normalizeLanguage(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const language = value.trim().toLowerCase()
  return LANGUAGES.has(language) ? language : undefined
}

function normalizeSpeed(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  return Math.round(clamp(value, 0.5, 2) * 10) / 10
}

function normalizeMaxMinutes(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  // 0 means no limit: the call runs until either side ends it.
  return clampInteger(value, 0, 1440)
}

function normalizeAgentID(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const agentID = value.trim()
  return agentID ? agentID.slice(0, 200) : undefined
}

function phonicSpeed(value: number): number {
  return Math.round(clamp(value, 0.5, 2) * 10) / 10
}

function clampInteger(value: number, min: number, max: number): number {
  return Math.round(clamp(value, min, max))
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}
