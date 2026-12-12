/**
 * Phonic Voice — reading the developer's other sessions.
 *
 * The voice call is attached to one session, but the developer works across
 * many. These helpers list them, read a past conversation, and resolve a spoken
 * name such as "the demo project" to one session.
 */

export interface SessionSummary {
  id: string
  title: string
  /** The folder the session runs in, as its last path segment. */
  folder: string
  /** The full folder path. */
  directory: string
  /** Epoch milliseconds of the last update. */
  updated: number
}

export interface SessionTurn {
  who: "user" | "assistant"
  text: string
}

interface SessionInfoLike {
  id?: string
  title?: string
  time?: { updated?: number }
  location?: { directory?: string }
}

interface ClientLike {
  session: {
    list(input?: { limit?: number; search?: string }): Promise<{ data?: SessionInfoLike[] } | undefined>
    get(input: { sessionID: string }): Promise<SessionInfoLike | { data?: SessionInfoLike } | undefined>
    context(input: { sessionID: string }): Promise<readonly unknown[]>
  }
}

const MAX_TITLE = 120
const MAX_TURN_CHARS = 500

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function folderOf(directory: string | undefined): string {
  if (!directory) return ""
  const parts = directory.split(/[\\/]+/).filter(Boolean)
  return parts[parts.length - 1] ?? directory
}

function toSummary(value: SessionInfoLike | undefined): SessionSummary | undefined {
  const id = typeof value?.id === "string" ? value.id : ""
  if (!id) return undefined
  const title = typeof value?.title === "string" && value.title.trim() ? value.title.trim() : "Untitled session"
  const updated = typeof value?.time?.updated === "number" ? value.time.updated : 0
  return {
    id,
    title: title.slice(0, MAX_TITLE),
    folder: folderOf(value?.location?.directory),
    directory: value?.location?.directory ?? "",
    updated,
  }
}

/** Sessions across every project, newest first. */
export async function listSessions(client: ClientLike, limit = 12): Promise<SessionSummary[]> {
  const response = await client.session.list({ limit: Math.max(1, Math.min(50, limit)) })
  const items = Array.isArray(response?.data) ? response.data : []
  const sessions: SessionSummary[] = []
  const seen = new Set<string>()
  for (const item of items) {
    const summary = toSummary(item)
    if (!summary || seen.has(summary.id)) continue
    seen.add(summary.id)
    sessions.push(summary)
  }
  sessions.sort((a, b) => b.updated - a.updated)
  return sessions
}

/** One session's info, unwrapping the client's response shape. */
export async function getSession(client: ClientLike, sessionID: string): Promise<SessionSummary | undefined> {
  const response = await client.session.get({ sessionID })
  const record = asRecord(response)
  const nested = record && asRecord(record.data) ? (record.data as SessionInfoLike) : undefined
  return toSummary((nested ?? (response as SessionInfoLike | undefined)) as SessionInfoLike | undefined)
}

/**
 * Finds a session from what the developer said: an id, an exact title, or a
 * title that contains the words. Most recent wins on a tie.
 */
export async function resolveSession(client: ClientLike, query: string): Promise<SessionSummary | undefined> {
  const text = typeof query === "string" ? query.trim() : ""
  if (!text) return undefined

  const sessions = await listSessions(client, 50)
  const byId = sessions.find((session) => session.id === text)
  if (byId) return byId

  const needle = text.toLowerCase()
  const exact = sessions.find((session) => session.title.toLowerCase() === needle)
  if (exact) return exact

  const contains = sessions.find((session) => session.title.toLowerCase().includes(needle))
  if (contains) return contains

  // Fall back to a server-side search so an old session still turns up.
  const response = await client.session.list({ limit: 20, search: text })
  const items = Array.isArray(response?.data) ? response.data : []
  for (const item of items) {
    const summary = toSummary(item)
    if (summary) return summary
  }
  return undefined
}

function messageText(message: Record<string, unknown>): string {
  const parts: string[] = []
  const content = Array.isArray(message.content) ? message.content : []
  for (const block of content) {
    const part = asRecord(block)
    if (part?.type === "text" && typeof part.text === "string") {
      const text = plain(part.text)
      if (text) parts.push(text)
    }
  }
  if (parts.length === 0 && typeof message.text === "string") {
    const text = plain(message.text)
    if (text) parts.push(text)
  }
  return parts.join("\n").trim()
}

/**
 * Markdown is for reading, not for saying. The voice agent gets these turns as
 * text and used to read `**Commit**` and backticks aloud.
 */
function plain(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/\*\*|__|~~|\*/g, "")
    .replace(/\s+/g, " ")
    .trim()
}

/** The last few spoken turns of a session, oldest first. */
export async function readSessionTurns(
  client: ClientLike,
  sessionID: string,
  maxTurns = 8,
): Promise<SessionTurn[]> {
  const messages = await client.session.context({ sessionID })
  const turns: SessionTurn[] = []
  for (const item of messages) {
    const message = asRecord(item)
    if (!message) continue
    const type = message.type
    if (type !== "user" && type !== "assistant") continue
    const text = messageText(message)
    if (!text) continue
    turns.push({
      who: type,
      text: text.length > MAX_TURN_CHARS ? `${text.slice(0, MAX_TURN_CHARS)}…` : text,
    })
  }
  const limit = Math.max(1, Math.min(30, maxTurns))
  return turns.slice(-limit)
}
