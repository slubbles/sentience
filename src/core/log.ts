import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"

export type EntryKind =
  | "user"
  | "assistant"
  | "tool_call"
  | "tool_result"
  | "screen"
  | "file_read"
  | "note"
  | "decision"

export type Label = "important" | "routine" | "noise"
export type RenderMode = "full" | "summary" | "pointer"

export interface LogEntry {
  id: string
  ts: string
  kind: EntryKind
  source: string
  text: string
  refs?: string[]
  blob?: string
  tokens_est?: number
  label?: Label
  summary?: string
  render?: RenderMode
}

export interface LabelPatch {
  id: string
  label?: Label
  summary?: string
  render?: RenderMode
}

export interface AppendInput {
  kind: EntryKind
  source: string
  text: string
  refs?: string[]
  blob?: string
  tokens_est?: number
  ts?: string
}

const pad = (n: number) => String(n).padStart(6, "0")

async function readLines(path: string): Promise<string[]> {
  try {
    const raw = await readFile(path, "utf8")
    return raw.split("\n").filter((line) => line.trim().length > 0)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return []
    throw err
  }
}

/**
 * One session = one folder, and log.jsonl is append-only: entries are never
 * edited or removed. Curator labels live in a sidecar (labels.jsonl) and are
 * merged on read, so the raw record always stays exactly as written.
 */
export class SessionLog {
  private entries: LogEntry[] = []
  private labels = new Map<string, LabelPatch>()
  private next = 1
  private stamp = ""

  private constructor(readonly dir: string) {}

  static async open(root: string, sessionId: string): Promise<SessionLog> {
    const dir = join(root, "sessions", sessionId)
    await mkdir(join(dir, "blobs"), { recursive: true })
    const log = new SessionLog(dir)
    await log.load()
    return log
  }

  private async stampOf(): Promise<string> {
    const parts: string[] = []
    for (const name of [this.path(), join(this.dir, "labels.jsonl")]) {
      try {
        const s = await stat(name)
        parts.push(`${s.size}:${s.mtimeMs}`)
      } catch {
        parts.push("-")
      }
    }
    return parts.join("|")
  }

  private async load(): Promise<void> {
    // Stamp before reading: a write landing mid-read then mismatches on the
    // next refresh and forces one more reload, instead of being missed.
    this.stamp = await this.stampOf()
    this.entries = []
    this.labels = new Map()
    this.next = 1
    for (const line of await readLines(this.path())) {
      const entry = JSON.parse(line) as LogEntry
      this.entries.push(entry)
      this.next = Math.max(this.next, Number.parseInt(entry.id, 10) + 1 || this.next)
    }
    for (const line of await readLines(join(this.dir, "labels.jsonl"))) {
      const patch = JSON.parse(line) as LabelPatch
      this.applyLabel(patch)
    }
  }

  /**
   * Reload from disk if another process wrote since we loaded - the other
   * agent's pooled MCP server, or the CLI. The file is the truth and memory
   * is a cache; without this a long-lived server answers recall() from the
   * log as it was at startup, and two writers mint colliding entry ids.
   */
  async refresh(): Promise<void> {
    if ((await this.stampOf()) !== this.stamp) await this.load()
  }

  path(): string {
    return join(this.dir, "log.jsonl")
  }

  all(): readonly LogEntry[] {
    return this.entries
  }

  get(id: string): LogEntry | undefined {
    return this.entries.find((entry) => entry.id === id)
  }

  async append(input: AppendInput): Promise<LogEntry> {
    await this.refresh()
    const entry: LogEntry = {
      id: pad(this.next),
      ts: input.ts ?? new Date().toISOString(),
      kind: input.kind,
      source: input.source,
      text: input.text,
      ...(input.refs ? { refs: input.refs } : {}),
      ...(input.blob ? { blob: input.blob } : {}),
      ...(input.tokens_est !== undefined ? { tokens_est: input.tokens_est } : {}),
    }
    await appendFile(this.path(), `${JSON.stringify(entry)}\n`, "utf8")
    this.entries.push(entry)
    this.next += 1
    this.stamp = await this.stampOf()
    return entry
  }

  async label(patch: LabelPatch): Promise<void> {
    await this.refresh()
    this.applyLabel(patch)
    await appendFile(join(this.dir, "labels.jsonl"), `${JSON.stringify(patch)}\n`, "utf8")
    this.stamp = await this.stampOf()
  }

  private applyLabel(patch: LabelPatch): void {
    const merged = { ...this.labels.get(patch.id), ...patch }
    this.labels.set(patch.id, merged)
    const entry = this.get(patch.id)
    if (!entry) return
    if (merged.label) entry.label = merged.label
    if (merged.summary) entry.summary = merged.summary
    if (merged.render) entry.render = merged.render
  }

  async writeBlob(data: Buffer, ext = "png"): Promise<string> {
    const name = `blobs/${pad(this.next)}.${ext}`
    await writeFile(join(this.dir, name), data)
    return name
  }

  stats(): { entries: number; chars: number; tokensEst: number } {
    const chars = this.entries.reduce((sum, entry) => sum + entry.text.length, 0)
    return { entries: this.entries.length, chars, tokensEst: Math.ceil(chars / 4) }
  }
}
