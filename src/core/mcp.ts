import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { homedir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { SessionLog } from "./log.js"
import { recall } from "./recall.js"
import { BrowserHands } from "../hands/browser.js"

/** Where session logs live. Never inside the public repo. */
export function defaultRoot(): string {
  return process.env.SENTIENCE_HOME ?? join(homedir(), ".sentience")
}

export interface ServeOptions {
  sessionId?: string
  root?: string
}

/**
 * The MCP server: the same four tools for every agent that speaks MCP.
 * It writes nothing but the session log; the log is the memory.
 */
export async function serve(opts: ServeOptions = {}): Promise<void> {
  const sessionId = opts.sessionId ?? process.env.SENTIENCE_SESSION ?? "default"
  const log = await SessionLog.open(opts.root ?? defaultRoot(), sessionId)

  const server = new McpServer({ name: "sentience", version: "0.0.1" })

  server.registerTool(
    "recall",
    {
      title: "Recall",
      description:
        "Ask about anything from this session. The whole session log is sent to SubQ Savant in one request - no search, no chunks - and the answer cites entry ids.",
      inputSchema: { question: z.string().describe("What you want to know about the session") },
    },
    async ({ question }) => {
      const result = await recall(log, question)
      return {
        content: [
          {
            type: "text",
            text: `${result.answer}\n\n[${result.promptTokens} prompt tokens | ${log.all().length} log entries | ${result.model}]`,
          },
        ],
      }
    },
  )

  server.registerTool(
    "search_log",
    {
      title: "Search the log",
      description: "Exact (case-insensitive) text search over the raw session log. Returns entry ids and snippets; use expand to read one in full.",
      inputSchema: { query: z.string(), limit: z.number().int().positive().max(50).optional() },
    },
    async ({ query, limit }) => {
      const needle = query.toLowerCase()
      const hits = log
        .all()
        .filter((entry) => entry.text.toLowerCase().includes(needle))
        .slice(-(limit ?? 10))
        .map((entry) => {
          const at = entry.text.toLowerCase().indexOf(needle)
          const start = Math.max(0, at - 80)
          const snippet = entry.text.slice(start, start + 240).replace(/\s+/g, " ")
          return `[${entry.id}] ${entry.source}/${entry.kind}: ...${snippet}...`
        })
      return { content: [{ type: "text", text: hits.length ? hits.join("\n") : "No matches." }] }
    },
  )

  server.registerTool(
    "expand",
    {
      title: "Expand an entry",
      description: "Read one log entry in full, verbatim, by its id.",
      inputSchema: { id: z.string() },
    },
    async ({ id }) => {
      const entry = log.get(id)
      if (!entry) return { content: [{ type: "text", text: `No entry ${id}.` }], isError: true }
      return { content: [{ type: "text", text: entry.text }] }
    },
  )

  server.registerTool(
    "session_info",
    {
      title: "Session info",
      description: "Where this session's log lives and how big it is.",
      inputSchema: {},
    },
    async () => {
      const stats = log.stats()
      return {
        content: [
          {
            type: "text",
            text: `session: ${sessionId}\nlog: ${log.path()}\nentries: ${stats.entries}\nchars: ${stats.chars}\n~tokens: ${stats.tokensEst}`,
          },
        ],
      }
    },
  )

  server.registerTool(
    "log_turn",
    {
      title: "Log a turn",
      description: "Append something to this session's log so it is remembered later (the raw text is kept forever).",
      inputSchema: {
        text: z.string(),
        kind: z
          .enum(["user", "assistant", "tool_call", "tool_result", "screen", "file_read", "note", "decision"])
          .optional(),
        source: z.string().optional(),
      },
    },
    async ({ text, kind, source }) => {
      const entry = await log.append({ kind: kind ?? "note", source: source ?? "mcp", text })
      return { content: [{ type: "text", text: `logged ${entry.id}` }] }
    },
  )

  const hands = new BrowserHands()

  server.registerTool(
    "open_url",
    {
      title: "Open a URL",
      description: "Open a URL in the real Chrome window and return the page title.",
      inputSchema: { url: z.string() },
    },
    async ({ url }) => ({ content: [{ type: "text", text: await hands.openUrl(url) }] }),
  )

  server.registerTool(
    "click",
    {
      title: "Click",
      description: "Click a link or button by its text, or a CSS selector.",
      inputSchema: { target: z.string() },
    },
    async ({ target }) => ({ content: [{ type: "text", text: await hands.click(target) }] }),
  )

  server.registerTool(
    "type_text",
    {
      title: "Type text",
      description: "Type into whatever is focused in the browser.",
      inputSchema: { text: z.string() },
    },
    async ({ text }) => ({ content: [{ type: "text", text: await hands.type(text) }] }),
  )

  server.registerTool(
    "press_key",
    {
      title: "Press a key",
      description: "Press a key or chord, e.g. Enter or Control+A.",
      inputSchema: { key: z.string() },
    },
    async ({ key }) => ({ content: [{ type: "text", text: await hands.press(key) }] }),
  )

  server.registerTool(
    "screenshot",
    {
      title: "Screenshot",
      description: "Screenshot the current browser page.",
      inputSchema: {},
    },
    async () => ({
      content: [{ type: "image", data: (await hands.screenshot()).toString("base64"), mimeType: "image/png" }],
    }),
  )

  await server.connect(new StdioServerTransport())
}
