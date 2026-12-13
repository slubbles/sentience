import { spawn } from "node:child_process"
import { lstat, open, readdir, readFile, realpath, stat } from "node:fs/promises"
import { extname, join, relative, resolve, sep } from "node:path"
import type { AppendInput, EntryKind, SessionLog } from "./log.js"
import { renderLog } from "./render.js"
import { estimateTokens } from "./tokens.js"

/**
 * Ingest real history (git, folders, transcripts, Notion pages) into a
 * session log. Everything goes through SessionLog.append, so ingested
 * entries sit in the same append-only log as live turns. Core functions
 * take an injectable fetch/clock so tests run fully offline.
 */

export type FetchFn = typeof fetch

export interface IngestCommonOptions {
  /** Stop cleanly once estimated tokens added reach this budget. */
  maxTokens?: number
  maxCommits?: number
  fetch?: FetchFn
  /** Alias for fetch, for callers that use the fetchFn name. */
  fetchFn?: FetchFn
  sleep?: (ms: number) => Promise<void>
  now?: () => Date
  notionToken?: string
  /** Notion block recursion depth cap. Default 3. */
  notionDepth?: number
}

export interface IngestSources {
  git?: string[]
  dirs?: string[]
  transcripts?: string[]
  notion?: boolean
}

export interface IngestOptions extends IngestCommonOptions, IngestSources {}

export interface SourceIngestResult {
  entries: number
  tokens: number
}

export interface IngestResult {
  entriesAdded: number
  tokensAdded: number
  /** Estimated rendered prompt tokens now in the session, after appends. */
  totalTokensEst: number
  budgetReached: boolean
  bySource: Record<string, SourceIngestResult>
}

export const MAX_ENTRY_CHARS = 16_000
export const MAX_GIT_DIFF_CHARS = 20_000
const MAX_NOTION_DEPTH = 3

const defaultSleep = (ms: number) => new Promise<void>((resolveFn) => setTimeout(resolveFn, ms))

function isWithin(rootReal: string, targetReal: string): boolean {
  return targetReal === rootReal || targetReal.startsWith(rootReal.endsWith(sep) ? rootReal : rootReal + sep)
}

/** Splits text into chunks of at most maxChars, preferring line boundaries. */
export function chunkText(text: string, maxChars = MAX_ENTRY_CHARS): string[] {
  if (maxChars <= 0) throw new Error("maxChars must be positive")
  const chunks: string[] = []
  let start = 0
  while (start < text.length) {
    if (text.length - start <= maxChars) {
      chunks.push(text.slice(start))
      break
    }
    const windowEnd = start + maxChars
    const cut = text.lastIndexOf("\n", windowEnd)
    const end = cut > start + Math.floor(maxChars * 0.5) ? cut + 1 : windowEnd
    chunks.push(text.slice(start, end))
    start = end
  }
  return chunks.length ? chunks : [""]
}

export class IngestWriter {
  entriesAdded = 0
  tokensAdded = 0
  budgetReached = false
  readonly bySource: Record<string, SourceIngestResult> = {}

  constructor(
    private readonly log: SessionLog,
    private readonly opts: IngestCommonOptions = {},
  ) {}

  /** Writes one entry unless the token budget is already spent. First entry always writes. */
  async write(sourceKey: string, input: AppendInput): Promise<boolean> {
    const est = estimateTokens(input.text)
    const max = this.opts.maxTokens
    if (max !== undefined && this.entriesAdded > 0 && this.tokensAdded + est > max) {
      this.budgetReached = true
      return false
    }
    const stamped: AppendInput = this.opts.now ? { ...input, ts: input.ts ?? this.opts.now().toISOString() } : input
    await this.log.append(stamped)
    this.entriesAdded += 1
    this.tokensAdded += est
    const bucket = this.bySource[sourceKey] ?? { entries: 0, tokens: 0 }
    bucket.entries += 1
    bucket.tokens += est
    this.bySource[sourceKey] = bucket
    if (max !== undefined && this.tokensAdded >= max) this.budgetReached = true
    return true
  }

  async writeChunked(
    sourceKey: string,
    kind: EntryKind,
    source: string,
    body: string,
    opts: { refs?: string[]; header?: (part: number, parts: number) => string; ts?: string } = {},
  ): Promise<void> {
    const chunks = chunkText(body)
    for (let i = 0; i < chunks.length; i += 1) {
      if (this.budgetReached && this.entriesAdded > 0) return
      const header = opts.header ? opts.header(i + 1, chunks.length) : ""
      const text = header ? `${header}\n\n${chunks[i]}` : chunks[i]
      const ok = await this.write(sourceKey, {
        kind,
        source,
        text,
        ...(opts.refs ? { refs: opts.refs } : {}),
        ...(opts.ts ? { ts: opts.ts } : {}),
      })
      if (!ok) return
    }
  }

  result(): SourceIngestResult & { entriesAdded: number; tokensAdded: number; budgetReached: boolean } {
    return {
      entries: this.entriesAdded,
      tokens: this.tokensAdded,
      entriesAdded: this.entriesAdded,
      tokensAdded: this.tokensAdded,
      budgetReached: this.budgetReached,
    }
  }
}

function stopped(writer: IngestWriter): boolean {
  return writer.budgetReached && writer.entriesAdded > 0
}

// ---------------------------------------------------------------- git

interface SpawnResult {
  text: string
  stderr: string
  code: number | null
  truncated: boolean
}

/** Runs a command with an argv array (no shell), keeping at most capChars of stdout. */
function runCollect(file: string, args: string[], capChars: number): Promise<SpawnResult> {
  return new Promise((resolveFn, rejectFn) => {
    const child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"] })
    const chunks: Buffer[] = []
    let kept = 0
    let truncated = false
    const errChunks: Buffer[] = []
    child.stdout.on("data", (chunk: Buffer) => {
      if (kept >= capChars) {
        truncated = true
        return
      }
      const room = capChars - kept
      if (chunk.length > room) {
        chunks.push(chunk.subarray(0, room))
        kept += room
        truncated = true
      } else {
        chunks.push(chunk)
        kept += chunk.length
      }
    })
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk))
    child.on("error", rejectFn)
    child.on("close", (code) => {
      resolveFn({
        text: Buffer.concat(chunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8").trim(),
        code,
        truncated,
      })
    })
  })
}

async function gitOrThrow(repo: string, args: string[], capChars: number): Promise<SpawnResult> {
  const res = await runCollect("git", ["-C", repo, ...args], capChars)
  if (res.code !== 0) {
    const detail = res.stderr.split("\n").filter(Boolean).slice(0, 2).join("; ")
    throw new Error(`git ${args[0]} failed in ${repo}${detail ? `: ${detail}` : ""}`)
  }
  return res
}

async function ingestGitInto(writer: IngestWriter, repoPath: string, opts: IngestCommonOptions): Promise<void> {
  const repo = resolve(repoPath)
  const listArgs = ["log", "--reverse", "--pretty=format:%H"]
  if (opts.maxCommits !== undefined) listArgs.push(`--max-count=${Math.max(0, Math.floor(opts.maxCommits))}`)
  const list = await gitOrThrow(repo, listArgs, 10_000_000)
  const hashes = list.text.split("\n").map((h) => h.trim()).filter(Boolean)
  for (const hash of hashes) {
    if (stopped(writer)) return
    const meta = await gitOrThrow(repo, ["show", "-s", "--format=%H%x1f%aI%x1f%an%x1f%s%x1f%b", hash], 1_000_000)
    const parts = meta.text.replace(/\x1e\s*$/, "").split("\x1f")
    const [, date, author, subject, body] = parts
    const diff = await runCollect("git", ["-C", repo, "show", `--format=`, "--patch", "--no-ext-diff", hash], MAX_GIT_DIFF_CHARS + 64)
    if (diff.code !== 0) {
      const detail = diff.stderr.split("\n").filter(Boolean).slice(0, 2).join("; ")
      throw new Error(`git show failed for ${hash.slice(0, 12)}${detail ? `: ${detail}` : ""}`)
    }
    let diffText = diff.text
    const diffTruncated = diff.truncated || diffText.length > MAX_GIT_DIFF_CHARS
    if (diffText.length > MAX_GIT_DIFF_CHARS) diffText = diffText.slice(0, MAX_GIT_DIFF_CHARS)
    const lines = [
      `commit ${hash}`,
      `Date: ${date ?? ""}`,
      `Author: ${author ?? ""}`,
      `Subject: ${subject ?? ""}`,
    ]
    if (body?.trim()) lines.push("", body.trim())
    lines.push("", diffText.trim() ? diffText.replace(/\n+$/, "") : "(no diff)")
    if (diffTruncated) lines.push("", "[diff truncated]")
    const ts = date && !Number.isNaN(Date.parse(date)) ? date : undefined
    await writer.write("git", {
      kind: "tool_result",
      source: "git",
      text: lines.join("\n"),
      refs: [hash],
      ...(ts ? { ts: new Date(date).toISOString() } : {}),
    })
  }
}

// ---------------------------------------------------------------- files

const SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "build", ".next", "coverage", ".cache",
  ".sentience", ".turbo", ".venv", "venv", "__pycache__",
])

const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".tif", ".tiff", ".svgz",
  ".pdf", ".zip", ".tar", ".gz", ".bz2", ".xz", ".7z", ".rar",
  ".exe", ".dll", ".so", ".dylib", ".class", ".jar", ".war", ".wasm",
  ".mp3", ".mp4", ".mov", ".avi", ".mkv", ".wav", ".ogg", ".webm", ".flac",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".db", ".sqlite", ".sqlite3",
])

export function isSecretFileName(name: string): boolean {
  const lower = name.toLowerCase()
  return (
    lower === ".env" ||
    lower.startsWith(".env.") ||
    lower.endsWith(".pem") ||
    lower.endsWith(".key") ||
    lower.includes("secret") ||
    lower.includes("credential") ||
    lower === "auth.json"
  )
}

export function isBinaryExtension(name: string): boolean {
  return BINARY_EXTENSIONS.has(extname(name).toLowerCase())
}

async function collectFiles(root: string): Promise<string[]> {
  const rootAbs = resolve(root)
  const rootReal = await realpath(rootAbs)
  const found: string[] = []
  const stack: string[] = [rootAbs]
  while (stack.length) {
    const dir = stack.pop() as string
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    const subdirs: string[] = []
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        let targetReal: string
        try {
          targetReal = await realpath(full)
        } catch {
          continue
        }
        if (!isWithin(rootReal, targetReal)) continue // symlink escaping the folder
        const targetStat = await stat(targetReal).catch(() => null)
        if (!targetStat) continue
        if (targetStat.isDirectory()) continue // never follow dir symlinks; avoids cycles
        if (targetStat.isFile()) found.push(full)
        continue
      }
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        subdirs.push(full)
      } else if (entry.isFile()) {
        found.push(full)
      }
    }
    subdirs.reverse()
    stack.push(...subdirs)
  }
  found.sort((a, b) => relative(rootAbs, a).localeCompare(relative(rootAbs, b)))
  return found
}

async function sniffBinary(path: string): Promise<boolean> {
  const handle = await open(path, "r")
  try {
    const buf = Buffer.alloc(8192)
    const { bytesRead } = await handle.read(buf, 0, 8192, 0)
    return buf.subarray(0, bytesRead).includes(0)
  } finally {
    await handle.close()
  }
}

async function ingestDirInto(writer: IngestWriter, dirPath: string, opts: IngestCommonOptions): Promise<void> {
  void opts
  const rootAbs = resolve(dirPath)
  const rootStat = await stat(rootAbs).catch(() => null)
  if (!rootStat?.isDirectory()) throw new Error(`--dir path is not a folder: ${dirPath}`)
  for (const full of await collectFiles(rootAbs)) {
    if (stopped(writer)) return
    const rel = relative(rootAbs, full).split(sep).join("/")
    const name = full.split(sep).pop() ?? rel
    if (isSecretFileName(name)) continue
    if (isBinaryExtension(name)) continue
    if (await sniffBinary(full).catch(() => true)) continue
    const text = await readFile(full, "utf8").catch(() => null)
    if (text === null || !text.trim() || text.includes("\0")) continue
    await writer.writeChunked("dir", "file_read", "ingest-dir", text, {
      refs: [rel],
      header: (part, parts) => (parts > 1 ? `File: ${rel} (part ${part}/${parts})` : `File: ${rel}`),
    })
  }
}

// ---------------------------------------------------------------- transcripts

export interface TranscriptTurn {
  role: string
  text: string
}

const SKIP_ROLES = new Set(["system", "tool", "function", "developer"])

function contentToText(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const part of content) {
      if (typeof part === "string") {
        parts.push(part)
        continue
      }
      if (!part || typeof part !== "object") continue
      const p = part as Record<string, unknown>
      const type = typeof p.type === "string" ? p.type : ""
      if (type === "tool_use" || type === "tool_result" || type === "tool_call" || type === "function_call") continue
      if (typeof p.text === "string") parts.push(p.text)
      else if (typeof p.content === "string") parts.push(p.content)
      else if (p.content !== undefined) parts.push(contentToText(p.content))
    }
    return parts.join("\n")
  }
  if (content && typeof content === "object") {
    const obj = content as Record<string, unknown>
    if (typeof obj.text === "string") return obj.text
    if (typeof obj.content === "string") return obj.content
  }
  return ""
}

export function extractTranscriptTurns(value: unknown): TranscriptTurn[] {
  if (Array.isArray(value)) return value.flatMap((item) => extractTranscriptTurns(item))
  if (!value || typeof value !== "object") return []
  const obj = value as Record<string, unknown>
  for (const key of ["messages", "turns", "history", "conversation", "chat"]) {
    if (Array.isArray(obj[key])) return (obj[key] as unknown[]).flatMap((item) => extractTranscriptTurns(item))
  }
  const roleRaw = typeof obj.role === "string" ? obj.role : typeof obj.type === "string" && obj.type !== "message" ? "" : ""
  const role = roleRaw.toLowerCase()
  const contentValue = obj.content !== undefined ? obj.content : obj.text !== undefined ? obj.text : undefined
  if (contentValue !== undefined && (role || obj.role !== undefined || "content" in obj)) {
    const effectiveRole = role || "note"
    if (SKIP_ROLES.has(effectiveRole)) return []
    const text = contentToText(contentValue).trim()
    return text ? [{ role: effectiveRole, text }] : []
  }
  const turns: TranscriptTurn[] = []
  for (const [key, mapped] of [["user", "user"], ["human", "user"], ["assistant", "assistant"]] as const) {
    if (typeof obj[key] === "string" && (obj[key] as string).trim()) turns.push({ role: mapped, text: (obj[key] as string).trim() })
  }
  return turns
}

function parseTranscriptText(raw: string): TranscriptTurn[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  // JSONL first: any line that parses to turns counts.
  const jsonlTurns: TranscriptTurn[] = []
  let sawJsonLine = false
  for (const line of raw.split("\n")) {
    const t = line.trim()
    if (!t.startsWith("{") && !t.startsWith("[")) continue
    try {
      const turns = extractTranscriptTurns(JSON.parse(t))
      if (turns.length) {
        sawJsonLine = true
        jsonlTurns.push(...turns)
      }
    } catch {
      // not JSONL
    }
  }
  if (sawJsonLine) return jsonlTurns
  try {
    const turns = extractTranscriptTurns(JSON.parse(trimmed))
    if (turns.length) return turns
  } catch {
    // plain text below
  }
  return [{ role: "note", text: raw }]
}

const TRANSCRIPT_EXTENSIONS = new Set([".jsonl", ".json", ".txt", ".md", ".log"])

async function ingestTranscriptsInto(writer: IngestWriter, target: string, opts: IngestCommonOptions): Promise<void> {
  void opts
  const abs = resolve(target)
  const info = await stat(abs).catch(() => null)
  if (!info) throw new Error(`--transcripts path not found: ${target}`)
  let files: string[]
  if (info.isDirectory()) {
    files = (await collectFiles(abs)).filter((f) => {
      const name = f.split(sep).pop() ?? f
      return TRANSCRIPT_EXTENSIONS.has(extname(name).toLowerCase()) && !isSecretFileName(name) && !isBinaryExtension(name)
    })
  } else {
    files = [abs]
  }
  for (const full of files) {
    if (stopped(writer)) return
    const name = full.split(sep).pop() ?? full
    if (isSecretFileName(name)) continue
    const raw = await readFile(full, "utf8").catch(() => null)
    if (raw === null || !raw.trim()) continue
    const turns = parseTranscriptText(raw)
    for (const turn of turns) {
      if (stopped(writer)) return
      const kind: EntryKind = turn.role === "user" ? "user" : turn.role === "assistant" ? "assistant" : "note"
      await writer.writeChunked("transcripts", kind, "transcripts", turn.text, { refs: [name] })
    }
  }
}

// ---------------------------------------------------------------- notion

const NOTION_API = "https://api.notion.com/v1"

async function notionRequest(
  fetchFn: FetchFn,
  sleep: (ms: number) => Promise<void>,
  token: string,
  url: string,
  init: { method: string; body?: unknown },
  maxRetries = 2,
): Promise<unknown> {
  let lastError = ""
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (attempt > 0) await sleep(200 * 2 ** (attempt - 1))
    const res = await fetchFn(url, {
      method: init.method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Notion-Version": "2022-06-28",
        "Content-Type": "application/json",
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    })
    if (res.ok) return res.json()
    const bodyText = await res.text().catch(() => "")
    let detail = bodyText.slice(0, 300)
    try {
      const json = JSON.parse(bodyText) as { message?: string; code?: string }
      if (json.message) detail = json.code ? `${json.code}: ${json.message}` : json.message
    } catch {
      // keep raw detail
    }
    lastError = `Notion API ${res.status}: ${detail}`
    if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) continue
    throw new Error(lastError)
  }
  throw new Error(lastError || "Notion API request failed")
}

function richTextToString(rich: unknown): string {
  if (!Array.isArray(rich)) return ""
  return rich
    .map((part) => {
      if (!part || typeof part !== "object") return ""
      const p = part as { plain_text?: string; text?: { content?: string }; content?: string }
      return p.plain_text ?? p.text?.content ?? p.content ?? ""
    })
    .join("")
}

function blockLine(block: Record<string, unknown>): string {
  const type = typeof block.type === "string" ? block.type : ""
  if (!type) return ""
  const data = (block[type] ?? {}) as Record<string, unknown>
  if (type === "child_page" || type === "child_database") return typeof data.title === "string" ? `# ${data.title}` : ""
  const text = richTextToString(data.rich_text)
  if (!text.trim()) return ""
  if (type === "heading_1") return `# ${text}`
  if (type === "heading_2") return `## ${text}`
  if (type === "heading_3") return `### ${text}`
  if (type === "bulleted_list_item") return `- ${text}`
  if (type === "numbered_list_item") return `1. ${text}`
  if (type === "to_do") return `- [${data.checked ? "x" : " "}] ${text}`
  if (type === "quote" || type === "callout") return `> ${text}`
  if (type === "code") return text
  return text
}

function notionPageTitle(page: Record<string, unknown>): string {
  const props = (page.properties ?? {}) as Record<string, unknown>
  for (const value of Object.values(props)) {
    if (!value || typeof value !== "object") continue
    const v = value as { type?: string; title?: unknown }
    if (v.type === "title") {
      const title = richTextToString(v.title).trim()
      if (title) return title
    }
  }
  const direct = richTextToString((props.title as { title?: unknown } | undefined)?.title).trim()
  if (direct) return direct
  if (Array.isArray(page.title)) {
    const title = richTextToString(page.title).trim()
    if (title) return title
  }
  return "(untitled)"
}

async function fetchBlockLines(
  fetchFn: FetchFn,
  sleep: (ms: number) => Promise<void>,
  token: string,
  blockId: string,
  depth: number,
  maxDepth: number,
): Promise<string[]> {
  const lines: string[] = []
  let cursor: string | undefined
  do {
    const url = `${NOTION_API}/blocks/${encodeURIComponent(blockId)}/children?page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ""}`
    const payload = (await notionRequest(fetchFn, sleep, token, url, { method: "GET" })) as {
      results?: Record<string, unknown>[]
      has_more?: boolean
      next_cursor?: string | null
    }
    for (const block of payload.results ?? []) {
      const line = blockLine(block)
      if (line) lines.push(line)
      if (block.has_children === true && depth < maxDepth && typeof block.id === "string") {
        lines.push(...(await fetchBlockLines(fetchFn, sleep, token, block.id, depth + 1, maxDepth)))
      }
    }
    cursor = payload.has_more && payload.next_cursor ? payload.next_cursor : undefined
  } while (cursor)
  return lines
}

async function ingestNotionInto(writer: IngestWriter, opts: IngestCommonOptions): Promise<void> {
  const token = (opts.notionToken ?? process.env.NOTION_API_KEY ?? "").trim()
  if (!token) {
    throw new Error("NOTION_API_KEY is not set: pass --notion-token <token> or set NOTION_API_KEY in the environment")
  }
  const fetchFn = opts.fetch ?? opts.fetchFn ?? globalThis.fetch
  const sleep = opts.sleep ?? defaultSleep
  const maxDepth = opts.notionDepth ?? MAX_NOTION_DEPTH
  let cursor: string | undefined
  do {
    const body: Record<string, unknown> = {
      filter: { property: "object", value: "page" },
      page_size: 100,
      ...(cursor ? { start_cursor: cursor } : {}),
    }
    const payload = (await notionRequest(fetchFn, sleep, token, `${NOTION_API}/search`, { method: "POST", body })) as {
      results?: Record<string, unknown>[]
      has_more?: boolean
      next_cursor?: string | null
    }
    for (const page of payload.results ?? []) {
      if (stopped(writer)) return
      const id = typeof page.id === "string" ? page.id : ""
      if (!id) continue
      const title = notionPageTitle(page)
      const url =
        typeof page.url === "string" && page.url
          ? page.url
          : `https://www.notion.so/${id.replace(/-/g, "")}`
      const bodyLines = await fetchBlockLines(fetchFn, sleep, token, id, 0, maxDepth)
      const text = [`# ${title}`, url, "", ...bodyLines].join("\n").trimEnd()
      await writer.writeChunked("notion", "note", "notion", text, { refs: [id, url] })
    }
    cursor = payload.has_more && payload.next_cursor ? payload.next_cursor : undefined
  } while (cursor)
}

// ---------------------------------------------------------------- orchestration

async function ingestInto(log: SessionLog, sources: IngestSources, opts: IngestCommonOptions): Promise<IngestResult> {
  const writer = new IngestWriter(log, opts)
  for (const repo of sources.git ?? []) {
    if (stopped(writer)) break
    await ingestGitInto(writer, repo, opts)
  }
  for (const dir of sources.dirs ?? []) {
    if (stopped(writer)) break
    await ingestDirInto(writer, dir, opts)
  }
  for (const target of sources.transcripts ?? []) {
    if (stopped(writer)) break
    await ingestTranscriptsInto(writer, target, opts)
  }
  if (sources.notion && !stopped(writer)) {
    await ingestNotionInto(writer, opts)
  }
  await log.refresh()
  const rendered = renderLog(log.all())
  return {
    entriesAdded: writer.entriesAdded,
    tokensAdded: writer.tokensAdded,
    totalTokensEst: rendered.tokens,
    budgetReached: writer.budgetReached,
    bySource: writer.bySource,
  }
}

/** Ingest all requested sources into the log, sharing one token budget. */
export async function ingest(log: SessionLog, opts: IngestOptions = {}): Promise<IngestResult> {
  return ingestInto(log, { git: opts.git, dirs: opts.dirs, transcripts: opts.transcripts, notion: opts.notion }, opts)
}

export async function ingestGit(log: SessionLog, repoPath: string, opts: IngestCommonOptions = {}): Promise<IngestResult> {
  return ingestInto(log, { git: [repoPath] }, opts)
}

export async function ingestDir(log: SessionLog, dirPath: string, opts: IngestCommonOptions = {}): Promise<IngestResult> {
  return ingestInto(log, { dirs: [dirPath] }, opts)
}

export async function ingestTranscripts(log: SessionLog, path: string, opts: IngestCommonOptions = {}): Promise<IngestResult> {
  return ingestInto(log, { transcripts: [path] }, opts)
}

export async function ingestNotion(log: SessionLog, opts: IngestCommonOptions = {}): Promise<IngestResult> {
  return ingestInto(log, { notion: true }, opts)
}

/** Aliases with the ingest-from naming some callers expect. */
export const ingestFromGit = ingestGit
export const ingestFromDir = ingestDir
export const ingestFromTranscripts = ingestTranscripts
export const ingestFromNotion = ingestNotion
