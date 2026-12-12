/**
 * Phonic Voice — Grok-only tuning, kept pure so it can be tested in Node.
 * Nothing here is used by the Phonic or Gemini engine paths.
 */

import { carryoverCall } from "./carryover"
import type { JournalCall } from "./journal"

/** Spoken word for word when a fresh Grok call goes live with no earlier call to pick up. */
export const GROK_GREETING = "Voice connected. What are we working on?"

/** One sentence, quote marks removed, cut to a speakable length. */
function firstSentence(text: string, max: number): string {
  const sentence = text.replace(/["\u201c\u201d]/g, "").replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s/)[0] ?? ""
  return sentence.length > max ? `${sentence.slice(0, max - 3).trimEnd()}...` : sentence
}

/**
 * The opening line when an earlier call exists for this session or project:
 * where it stopped, in one breath, instead of asking what the work is (from the
 * UI r3 investigation). Falls back to the plain greeting for a first call, a
 * stale one (over 3 days) or a thin one. Spoken word for word, so kept short.
 */
export function grokGreeting(calls: readonly JournalCall[], sessionID: string, sessionDir?: string, now = Date.now()): string {
  const call = carryoverCall(calls, sessionID, sessionDir)
  if (!call) return GROK_GREETING
  const last = call.endedAt ?? call.turns[call.turns.length - 1]?.at ?? call.startedAt
  if (now - last > 3 * 24 * 3_600_000) return GROK_GREETING
  if (call.turns.length < 2) return GROK_GREETING
  let said = ""
  for (let i = call.turns.length - 1; i >= 0 && !said; i -= 1) {
    const turn = call.turns[i]
    if (turn.role !== "assistant") continue
    const sentence = firstSentence(turn.text, 110)
    if (sentence.length >= 25) said = sentence
  }
  if (!said) return GROK_GREETING
  const cut = call.ending === "disconnected" ? " We got cut off." : ""
  return `Back.${cut} Last thing: ${said} Pick up from there?`
}

/**
 * The fact a Grok call leaves in memory when it ends: what was being worked on
 * and where it stopped, not the opening line ("pick up where we left off").
 */
export function grokEndSummary(turns: readonly { role: "user" | "assistant"; text: string }[], day: string, title: string): string {
  let asked = ""
  for (let i = turns.length - 1; i >= 0 && !asked; i -= 1) {
    const turn = turns[i]
    if (turn.role !== "user") continue
    const text = turn.text.replace(/\s+/g, " ").trim()
    if (text.length > 15 && !/^(ok|okay|thanks|thank you|bye|goodbye)\b/i.test(text)) asked = firstSentence(text, 140)
  }
  let said = ""
  for (let i = turns.length - 1; i >= 0 && !said; i -= 1) {
    const turn = turns[i]
    if (turn.role === "assistant" && turn.text.trim().length >= 20) said = firstSentence(turn.text, 160)
  }
  if (!asked && !said) return ""
  const where = title ? ` in "${title}"` : ""
  return `On ${day} (voice call${where}) ${asked ? `you last asked: ${asked}` : "we talked"}${said ? ` I last said: ${said}` : ""}`
}

/** Grok Voice list price per minute of a session (docs.x.ai pricing, Dec 2026). */
export const GROK_COST_PER_MINUTE = 0.08

/**
 * Extra rules appended to the system prompt on Grok only. The same habits the
 * developer asked of the other engines, minus Gemini's narration workaround:
 * Grok speaks app lines itself (force_message), so the model never sees them.
 */
export const GROK_PERSONA = [
  "Rules for this engine:",
  "- You are on a voice call with the developer, the way a Grok voice call works: natural, direct, a little warm, never stiff.",
  "- Talk plain, simple, short and direct, as much as possible. One to three short spoken sentences. Everyday words, no jargon, no file paths, no code, no lists read aloud. Go technical only when he asks for the technical detail directly, and drop back to plain words after.",
  "- When you need a tool, call it straight away and say nothing before it: no \"let me check\", no \"one moment\". Speak after the result is back, and then say what it showed in one or two short sentences.",
  "- Background work (ask_opencode, spawn_task): say a two-to-three word acknowledgement such as \"On it.\", start it, and keep talking with him normally. When a result comes back (as the tool's output, or as a background result in these instructions), tell him straight away in plain words, without being asked. Never say you will report back and then stay quiet; if something is still running, say so.",
  "- Never say what a file, command, session, screen or video shows until that tool's result is back.",
  "- Be honest about what you can perceive. You cannot watch a video or see his screen continuously. The look tool takes one screenshot, or samples a few still frames of a video, and you get a description of that. So say \"I looked at a screenshot\" or \"I checked a few frames from it\", never \"I can see it\" or \"I'm watching\". For a video's sound, use hear.",
  "- If he asks whether you can watch a video or see his screen, say in a few words that you can look at a screenshot or a few frames, and call look right away. Do not promise to look later.",
  "- Do not promise to do something later. Do it now with a tool, start it in the background, or say plainly that you cannot.",
  "- He speaks English, Tagalog, or Taglish mixed within one sentence. Understand all of it, and reply in English unless he asks for Tagalog.",
  "- He uses push-to-talk: each turn you hear is complete. Answer it; do not wait for more.",
  "- App notes appear at the end of these instructions; they are context from the app, not from him.",
  "",
  "What you can do (pick the lightest tool that answers):",
  "- The project: read_file, list_files and run_command (quick commands only) answer most questions yourself; peek shows the branch and what changed. ask_opencode hands real coding work or deep questions to the coding session (background). spawn_task starts a separate background job when he wants several things at once.",
  "- Memory: recall_calls searches what was said on earlier calls (use it when he says \"where we left off\" or asks about a past call); remember, forget and recall_memory keep lasting facts and preferences. list_sessions, read_session and use_session reach his other coding sessions.",
  "- Eyes and ears: look takes a screenshot of his screen (or a window), or samples frames of a video or an image file, and describes it. hear checks a video's or audio file's sound and can transcribe the voiceover.",
  "- Hands, only when he asks you to do something on his screen: list_windows, focus_window, read_window, press_control, set_field, click, hold, scroll, type_text, press_key, dictate. Look or read the window first so you act on what is really there; say what you did in a few words.",
  "- The web: web_lookup searches, web_open reads a page, browse_task does a task in his browser.",
  "- end_the_call when he says goodbye; stay_silent when nothing needs saying.",
].join("\n")
