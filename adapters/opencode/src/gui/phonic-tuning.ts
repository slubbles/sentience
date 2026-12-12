/**
 * Phonic Voice — Phonic-only tuning, kept pure so it can be tested in Node.
 * Nothing here is used by the Grok or Gemini engine paths.
 */

import { GROK_GREETING } from "./grok-tuning"

/**
 * Extra rules appended to the Phonic call prompt (the conversation's system
 * prompt, sent in Phonic's config). The base prompt (SYSTEM_PROMPT in
 * index.ts) already covers tools, proof before "done", numbers and memory;
 * this only adds the r3 speaking habits the developer asked for, and corrects
 * the base prompt's screen-sharing line, which is not true on Phonic.
 */
export const PHONIC_PERSONA = [
  "Rules for this call:",
  "- Talk plain, simple, short and direct. Everyday words, no jargon, no file paths, no code, no lists read aloud. Go technical only when he asks for the technical detail, then drop back to plain words.",
  "- Do not narrate your tool calls. Call the tool without announcing it (no \"let me check\", \"lemme peek\", \"one sec\", \"checking...\"), then say what it showed in one or two short sentences.",
  "- Background work (ask_opencode, spawn_task): say in a few words that it started, then keep talking with him normally. Do not keep polling it or giving \"still working\" updates unless he asks. The app tells you when a job finishes; then tell him the result in one or two plain sentences.",
  "- On this call nothing streams his screen to you, whatever the screen-sharing setting says. look takes one screenshot, or samples a few still frames of a video, and describes it. Say \"I looked at a screenshot\" or \"I checked a few frames\", never that you watched or are watching. If he asks whether you can see his screen, say so in a few words and call look right away.",
  "- Do not promise to do something later. Do it now with a tool, start it in the background, or say plainly that you cannot.",
].join("\n")

/** Leftovers a Phonic call keeps for the next one, in their own slot (never seen by Grok or Gemini). */
export function phonicCarryStorage<T extends { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void }>(
  storage: T | undefined,
): T | undefined {
  if (!storage) return undefined
  const map = (key: string) => key.replace("phonic-voice:grok-carry:", "phonic-voice:phonic-carry:")
  return {
    getItem: (key: string) => storage.getItem(map(key)),
    setItem: (key: string, value: string) => storage.setItem(map(key), value),
    removeItem: (key: string) => storage.removeItem(map(key)),
  } as T
}

/**
 * Phonic streams one reply as text fragments, and the pieces spoken around a
 * tool call arrive with no space between them ("did.There's"). Puts the space
 * back where a sentence ends and the next starts with a capital letter. A dot
 * between two lowercase letters or digits (file.ts, v1.2, e.g.) is left alone.
 */
export function spaceSentences(text: string): string {
  return text.replace(/([\p{Ll}\p{N})"'\u2019\u201d][.!?\u2026]+|\.\.\.)(?=[\p{Lu}])/gu, "$1 ")
}

/** Phonic closes 4013 when the account cannot pay ("Ask the workspace owner to add a payment method."). */
export function isPhonicOutOfCredit(kind: string, message: string): boolean {
  return /\(4013\)|\b4013\b|payment method|out of credit|no credits/i.test(`${kind} ${message}`)
}

export const PHONIC_OUT_OF_CREDIT_MESSAGE =
  "Phonic is out of credit. Add a payment method or credits in your Phonic account, then try again."

/** The line spoken when a background job finishes on a Phonic call (kept short: Phonic says it word for word). */
export function phonicJobLine(title: string, said: string): string {
  const clean = said.replace(/\s+/g, " ").trim()
  return clean ? `The job "${title}" finished. ${clean.slice(0, 220)}` : `The job "${title}" finished without saying anything.`
}

/**
 * The opening-line option for a fresh Phonic call. Only a real recap ("Back. Last
 * thing: ... Pick up from there?") is sent; for a first or stale call nothing is
 * sent, so the agent's stored welcome plays exactly as before.
 */
export function phonicGreetingOption(greeting: string): { greeting?: string } {
  const line = greeting.trim()
  return line && line !== GROK_GREETING ? { greeting: line } : {}
}
