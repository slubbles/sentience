import type { SessionLog } from "./log.js"
import type { Settings } from "../hands/permissions.js"
import { REHEARSAL_QUESTION, seedRehearsal, type SeedResult } from "./rehearsal.js"

/**
 * Milestone 14/15 prep: the two-minute demo as data, plus the preflight a
 * recording needs. Locked decisions shape the script - there is no local
 * web page (the agents are the front doors), so the install beat is the
 * MCP wiring check, and the memory beat is the seeded minute-2 decision
 * from the rehearsal, asked live on camera.
 */

export interface DemoStep {
  at: string
  say: string
  do: string
}

const QUESTION_SAY = "What did we decide about the retry logic before I interrupted you?"

export const DEMO_STEPS: DemoStep[] = [
  {
    at: "0:00",
    say: "I can talk to my coding agent. It sees my screen. And it never forgets.",
    do: "Open the agent (Hermes or OpenCode) with the sentience MCP server connected; voice on.",
  },
  {
    at: "0:10",
    say: "One MCP entry, and the agent has a memory that never forgets.",
    do: "Show `sentience doctor` (key set, log path) - no web page, the agent is the front door.",
  },
  {
    at: "0:20",
    say: "Open YouTube and search lo-fi beats.",
    do: "Browser hands in real Chrome: open, type, play. (Needs browserControl: \"always\".)",
  },
  {
    at: "0:35",
    say: "Read the auth code in this repo and tell me what's wrong.",
    do: "The attached agent session reads the repo; voice narrates the result. Interrupt it mid-work.",
  },
  {
    at: "1:05",
    say: QUESTION_SAY,
    do: "Savant answers from the seeded session (`sentience demo --seed`), citing the minute-2 entry; the `[N prompt tokens | ...]` footer is the proof. No RAG, no chunking.",
  },
  {
    at: "1:35",
    say: "Fix it and run the tests.",
    do: "Hand the work order to the attached agent session; voice reports back when it lands.",
  },
  {
    at: "1:55",
    say: "No RAG, no chunking, no summarization. One context, the whole session.",
    do: "Close on the repo link: github.com/slubbles/sentience",
  },
]

/** The exact question the seeded demo session is built to answer. */
export const DEMO_QUESTION = REHEARSAL_QUESTION

export function formatDemoScript(): string {
  const lines = DEMO_STEPS.map((s) => `${s.at}  SAY: "${s.say}"\n      DO:  ${s.do}`)
  return `Two-minute demo script (milestones 14-15)\n\n${lines.join("\n")}\n`
}

export interface DemoReadinessInput {
  apiKey: string | undefined
  settings: Settings
  settingsPath: string
  /** Entries already in the demo session; 0 is fine before --seed. */
  sessionEntries: number
}

export interface DemoReadiness {
  ok: boolean
  issues: string[]
  warnings: string[]
}

/**
 * Preflight for a recording, pure so it is testable offline. Only the
 * browser hands gate the script: the YouTube beat cannot ask permission
 * mid-voice-turn. Desktop hands appear in no scripted beat, so they warn
 * rather than block.
 */
export function checkDemoReadiness(input: DemoReadinessInput): DemoReadiness {
  const issues: string[] = []
  const warnings: string[] = []
  if (!input.apiKey) issues.push("SUBQ_API_KEY is missing - recall (the memory beat) cannot run")
  if (input.settings.browserControl !== "always") {
    issues.push(
      `browserControl is "${input.settings.browserControl}" - set it to "always" in ${input.settingsPath} or the YouTube beat will refuse`,
    )
  }
  if (input.settings.desktopControl !== "always") {
    warnings.push(
      `desktopControl is "${input.settings.desktopControl}" - fine unless you ad-lib a desktop beat; set "always" in ${input.settingsPath} to be safe`,
    )
  }
  if (input.sessionEntries === 0) {
    warnings.push("demo session is empty - run `sentience demo --seed` to plant the minute-2 decision")
  }
  return { ok: issues.length === 0, issues, warnings }
}

/** Seed the recording session with the rehearsal's 30-minute log. */
export async function seedDemoSession(log: SessionLog): Promise<SeedResult> {
  return seedRehearsal(log)
}
