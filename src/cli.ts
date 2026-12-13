#!/usr/bin/env node
import { mkdir, mkdtemp } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { SessionLog, type AppendInput } from "./core/log.js"
import { defaultRoot, serve } from "./core/mcp.js"
import { recall } from "./core/recall.js"

/** Empty SENTIENCE_SESSION means unset (agent harnesses often export it blank). */
function sessionId(fallback: string): string {
  return process.env.SENTIENCE_SESSION?.trim() || fallback
}

function loadEnv(): void {
  const loader = (process as NodeJS.Process & { loadEnvFile?: (path?: string) => void }).loadEnvFile
  if (typeof loader !== "function") return
  for (const file of [".env", join(homedir(), ".sentience", ".env")]) {
    try {
      loader(file)
    } catch {
      // missing file: the real environment is enough
    }
  }
}

const HELP = `sentience - voice, eyes and hands for any coding agent, with a memory that never forgets

usage:
  sentience mcp [session-id]     run the MCP server (what agents connect to)
  sentience ask <question>       ask this session's memory, one shot
  sentience note <text>          write one entry to the session log
  sentience log                  append NDJSON/plain lines from stdin to the log
  sentience curate [--force]     label entries (Snap via Decisions API, rule fallback)
  sentience ingest --git <path> [--dir <path>] [--transcripts <path>] [--notion]
                                 load real history into a session log (see README)
  sentience rehearse [--live]    seeded 30-minute rehearsal; --live spends one Savant call
  sentience demo [--seed [--large | --tokens <N>]]   two-minute demo script + recording preflight; --seed plants the demo session, --large seeds 500000 tokens
  sentience init                 print how to plug it into Hermes and OpenCode
  sentience doctor               check the key, the log and the API

env:
  SUBQ_API_KEY        required for recall (Savant)
  SENTIENCE_HOME      where session logs live (default ~/.sentience)
  SENTIENCE_SESSION   session id (default "default")
`

async function init(): Promise<void> {
  const root = defaultRoot()
  await mkdir(root, { recursive: true })
  console.log(`logs will live in ${root}\n`)
  console.log("Hermes:")
  console.log("  hermes mcp add sentience -- node <this-repo>/dist/cli.js mcp\n")
  console.log("OpenCode v2 (~/.config/opencode/opencode.jsonc):")
  console.log(`  "mcp": {
    "servers": {
      "sentience": {
        "type": "local",
        "command": ["node", "<this-repo>/dist/cli.js", "mcp"],
        "cwd": "<this-repo>"
      }
    }
  }`)
}

async function doctor(): Promise<void> {
  const key = process.env.SUBQ_API_KEY
  console.log(`SUBQ_API_KEY: ${key ? `set (len ${key.length})` : "MISSING"}`)
  console.log(`SENTIENCE_HOME: ${defaultRoot()}`)
  const log = await SessionLog.open(defaultRoot(), sessionId("default"))
  const stats = log.stats()
  console.log(`session log: ${log.path()}`)
  console.log(`entries: ${stats.entries}  chars: ${stats.chars}  ~tokens: ${stats.tokensEst}`)
  if (!key) return
  try {
    const res = await fetch("https://api.subq.ai/v1/models", { headers: { authorization: `Bearer ${key}` } })
    console.log(`SubQ API: ${res.ok ? "reachable" : `HTTP ${res.status}`}`)
  } catch (err) {
    console.log(`SubQ API: unreachable (${(err as Error).message})`)
  }
}

async function main(): Promise<void> {
  loadEnv()
  const [cmd, ...args] = process.argv.slice(2)
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(HELP)
    return
  }
  if (cmd === "mcp") {
    await serve({ sessionId: args[0] })
    return
  }
  if (cmd === "init") {
    await init()
    return
  }
  if (cmd === "doctor") {
    await doctor()
    return
  }
  if (cmd === "note") {
    const text = args.join(" ").trim()
    if (!text) throw new Error("usage: sentience note <text>")
    const log = await SessionLog.open(defaultRoot(), sessionId("default"))
    const entry = await log.append({ kind: "note", source: "cli", text })
    console.log(`noted ${entry.id}`)
    return
  }
  if (cmd === "log") {
    // NDJSON on stdin: {"kind","source","text","refs"} or a plain line (a note).
    const log = await SessionLog.open(defaultRoot(), sessionId("default"))
    let buffer = ""
    let count = 0
    const write = async (line: string) => {
      let input: AppendInput = { kind: "note", source: "stdin", text: line }
      try {
        const parsed = JSON.parse(line) as Partial<AppendInput>
        if (typeof parsed.text === "string") {
          input = { kind: parsed.kind ?? "note", source: parsed.source ?? "stdin", text: parsed.text, refs: parsed.refs }
        }
      } catch {
        // plain text line
      }
      await log.append(input)
      count += 1
    }
    process.stdin.setEncoding("utf8")
    for await (const chunk of process.stdin) {
      buffer += chunk as string
      let at = buffer.indexOf("\n")
      while (at >= 0) {
        const line = buffer.slice(0, at).trim()
        buffer = buffer.slice(at + 1)
        if (line) await write(line)
        at = buffer.indexOf("\n")
      }
    }
    if (buffer.trim()) await write(buffer.trim())
    console.log(`logged ${count}`)
    return
  }
  if (cmd === "curate") {
    // Lazy import: the curator (and its model client) only loads when used.
    const { curateBatch, SNAP_MODEL } = await import("./core/curator.js")
    const force = args.includes("--force")
    const log = await SessionLog.open(defaultRoot(), sessionId("default"))
    await log.refresh()
    const targets = log.all().filter((entry) => force || !entry.label)
    const result = await curateBatch([...targets])
    for (const decision of result.decisions) {
      await log.label({ id: decision.id, label: decision.label, summary: decision.summary, render: decision.render })
    }
    console.log(`Curated ${result.curated} entries: ${result.viaSnap} via Snap (${SNAP_MODEL}), ${result.viaRules} via rules`)
    const hasKey = Boolean(process.env.SUBQ_API_KEY?.trim())
    if (!hasKey && result.curated > 0 && result.viaSnap === 0) {
      console.log("warning: SUBQ_API_KEY is not set, so every entry used rules")
    }
    for (const error of result.errors) console.log(`Snap error: ${error}`)
    if (hasKey && result.curated > 0 && result.viaSnap === 0 && result.errors.length > 0) {
      console.log("warning: SUBQ_API_KEY is set but every Snap call failed; entries were labelled by rules")
      process.exitCode = 1
    }
    return
  }
  if (cmd === "ingest") {
    const { ingest } = await import("./core/ingest.js")
    const git: string[] = []
    const dirs: string[] = []
    const transcripts: string[] = []
    let useNotion = false
    let notionToken: string | undefined
    let sessionArg: string | undefined
    let maxTokens: number | undefined
    let maxCommits: number | undefined
    const valueOf = (flag: string, inline: string | undefined, i: number): { value: string; next: number } => {
      if (inline !== undefined) return { value: inline, next: i }
      const next = args[i + 1]
      if (!next || next.startsWith("--")) throw new Error(`ingest: ${flag} needs a value`)
      return { value: next, next: i + 1 }
    }
    const parseCount = (flag: string, value: string): number => {
      const n = Number(value)
      if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) throw new Error(`ingest: ${flag} needs a positive integer, got "${value}"`)
      return n
    }
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]
      const eq = arg.indexOf("=")
      const flag = eq > 0 ? arg.slice(0, eq) : arg
      const inline = eq > 0 ? arg.slice(eq + 1) : undefined
      if (flag === "--git") { const r = valueOf(flag, inline, i); git.push(r.value); i = r.next }
      else if (flag === "--dir") { const r = valueOf(flag, inline, i); dirs.push(r.value); i = r.next }
      else if (flag === "--transcripts") { const r = valueOf(flag, inline, i); transcripts.push(r.value); i = r.next }
      else if (flag === "--notion") useNotion = true
      else if (flag === "--notion-token") { const r = valueOf(flag, inline, i); notionToken = r.value; i = r.next }
      else if (flag === "--session") { const r = valueOf(flag, inline, i); sessionArg = r.value; i = r.next }
      else if (flag === "--max-tokens") { const r = valueOf(flag, inline, i); maxTokens = parseCount(flag, r.value); i = r.next }
      else if (flag === "--max-commits") { const r = valueOf(flag, inline, i); maxCommits = parseCount(flag, r.value); i = r.next }
      else if (flag === "--help" || flag === "-h") {
        console.log("usage: sentience ingest (--git <path> | --dir <path> | --transcripts <path> | --notion) [--session <name>] [--max-tokens <N>] [--max-commits <N>] [--notion-token <token>]")
        return
      } else throw new Error(`ingest: unknown option "${arg}"`)
    }
    if (!git.length && !dirs.length && !transcripts.length && !useNotion) {
      throw new Error("ingest: give at least one source: --git <path>, --dir <path>, --transcripts <path>, or --notion")
    }
    if (useNotion && !notionToken && !process.env.NOTION_API_KEY?.trim()) {
      throw new Error("ingest: NOTION_API_KEY is not set: pass --notion-token <token> or set NOTION_API_KEY in the environment")
    }
    const log = await SessionLog.open(defaultRoot(), sessionArg?.trim() || sessionId("default"))
    const result = await ingest(log, {
      git, dirs, transcripts, notion: useNotion,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(maxCommits !== undefined ? { maxCommits } : {}),
      ...(notionToken !== undefined ? { notionToken } : {}),
    })
    const parts = Object.entries(result.bySource).map(([name, s]) => `${name}: ${s.entries} entries, ${s.tokens} tokens est`)
    console.log(`Ingested ${result.entriesAdded} entries${parts.length ? ` (${parts.join(", ")})` : ""}`)
    console.log(`Estimated tokens added: ${result.tokensAdded}`)
    console.log(`Estimated total prompt tokens now in session: ${result.totalTokensEst}`)
    if (result.budgetReached) {
      console.log(maxTokens !== undefined ? `Token budget reached (--max-tokens ${maxTokens}); stopped cleanly` : "Token budget reached; stopped cleanly")
    }
    return
  }
  if (cmd === "rehearse") {
    // Milestone 14 mechanics: seed a fresh 30-minute session outside the
    // real log, then ask about its minute-2 decision. Offline proves the
    // rendering; --live spends exactly one Savant call grading the citation.
    const { runRehearsal } = await import("./core/rehearsal.js")
    await mkdir(defaultRoot(), { recursive: true })
    const root = await mkdtemp(join(defaultRoot(), "rehearsal-"))
    const log = await SessionLog.open(root, "rehearsal")
    const report = await runRehearsal(log, { live: args.includes("--live") })
    console.log(`rehearsal log: ${log.path()} (${report.entries} entries, ${report.spanMinutes} minutes)`)
    console.log(`minute-2 decision: ${report.decisionId} in-full=${report.decisionRenderedInFull} verbatim=${report.decisionVerbatim}`)
    console.log(`question: ${report.question}`)
    if (report.live) {
      console.log(`\n${report.answer}`)
      console.log(`\n[${report.promptTokens} prompt tokens | citation ${report.citationFound ? "found" : "MISSING"} | limit ${report.answerMentionsLimit ? "found" : "MISSING"} | ${report.renderedTokens} rendered tokens est.]`)
    } else {
      console.log("offline: no API call made (add --live for one Savant recall)")
    }
    console.log(report.ok ? "REHEARSAL PASS" : "REHEARSAL FAIL")
    if (!report.ok) process.exitCode = 1
    return
  }
  if (cmd === "demo") {
    // Milestones 14-15 prep: print the timed script and check everything a
    // recording needs BEFORE the camera rolls. --seed plants the rehearsal
    // log in the demo session so the memory beat answers for real.
    const { checkDemoReadiness, formatDemoScript, seedDemoSession, DEMO_QUESTION, LARGE_DEMO_TOKENS } = await import("./core/demo.js")
    const { loadSettings, settingsPath } = await import("./hands/permissions.js")
    const sessionIdValue = sessionId("demo")
    const logFor = () => SessionLog.open(defaultRoot(), sessionIdValue)
    // --large is shorthand for --tokens 500000; --tokens may be "--tokens N" or "--tokens=N".
    let tokenTarget: number | undefined
    if (args.includes("--large")) tokenTarget = LARGE_DEMO_TOKENS
    const tokensAt = args.findIndex((a) => a === "--tokens" || a.startsWith("--tokens="))
    if (tokensAt >= 0) {
      const raw = args[tokensAt].startsWith("--tokens=") ? args[tokensAt].slice("--tokens=".length) : args[tokensAt + 1]
      const parsed = Number(raw)
      if (!raw || !Number.isInteger(parsed) || parsed <= 0) {
        throw new Error("usage: sentience demo --seed --tokens <positive integer>")
      }
      tokenTarget = parsed
    }
    const wantsSeed = args.includes("--seed") || tokenTarget !== undefined
    if (wantsSeed) {
      const log = await logFor()
      try {
        const seed = await seedDemoSession(log, tokenTarget === undefined ? {} : { tokens: tokenTarget })
        console.log(
          `demo session seeded: ${log.path()} (${seed.entries} entries, ${seed.spanMinutes} minutes, decision ${seed.decisionId}, ${seed.promptTokens} prompt tokens est.)`,
        )
        if (tokenTarget !== undefined) {
          console.log(`large seed: target ${tokenTarget} tokens, rendered ${seed.renderedTokens} tokens est. across ${seed.entries} entries`)
        }
      } catch (err) {
        console.log(`demo session not seeded: ${(err as Error).message} (delete ${log.dir} to re-seed)`)
      }
    }
    console.log(formatDemoScript())
    const settings = await loadSettings()
    const readiness = checkDemoReadiness({
      apiKey: process.env.SUBQ_API_KEY,
      settings,
      settingsPath: settingsPath(),
      sessionEntries: (await logFor()).all().length,
    })
    for (const issue of readiness.issues) console.log(`BLOCKER: ${issue}`)
    for (const warning of readiness.warnings) console.log(`warn: ${warning}`)
    console.log(
      readiness.ok
        ? `ready to record. memory beat: SENTIENCE_SESSION=${sessionIdValue} node dist/cli.js ask "${DEMO_QUESTION}" (or the MCP server with session "${sessionIdValue}")`
        : "not ready to record - fix the BLOCKER lines above",
    )
    if (!readiness.ok) process.exitCode = 1
    return
  }
  if (cmd === "ask") {
    const question = args.join(" ").trim()
    if (!question) throw new Error("usage: sentience ask <question>")
    const log = await SessionLog.open(defaultRoot(), sessionId("default"))
    const result = await recall(log, question)
    console.log(result.answer)
    console.log(`\n[${result.promptTokens} prompt tokens | ${log.all().length} log entries | ${result.model}]`)
    return
  }
  throw new Error(`unknown command: ${cmd} (try sentience help)`)
}

main().catch((err: Error) => {
  console.error(err.message)
  process.exit(1)
})
