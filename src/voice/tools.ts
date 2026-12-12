import type { SessionLog } from "../core/log.js"
import { recall, type RecallResult } from "../core/recall.js"
import type { MouseButton } from "../hands/desktop.js"

/**
 * The voice-facing tools (plan section 8, milestone 9), declared once and
 * routed to the memory core and the hands. The same list feeds Gemini Live
 * (see gemini-live.ts) and any other engine behind the VoiceEngine interface
 * (see engines.ts); the voice engine per agent stays per agent (locked
 * decision 4) - this module only decides what a spoken tool call does.
 *
 * Every call is written to the session log (tool_call in, tool_result out),
 * so a spoken session is remembered exactly like a typed one.
 */

export interface VoiceToolCall {
  id?: string
  name: string
  args?: Record<string, unknown>
}

export interface VoiceToolResult {
  /** JSON-able output handed back to the model as the function response. */
  output: Record<string, unknown>
  /**
   * A screenshot, for `look`. Kept out of `output`: an engine forwards it to
   * the model as an image frame instead of a giant base64 function response.
   */
  image?: { data: string; mimeType: string }
}

export interface VoiceToolDeclaration {
  name: string
  description: string
  parameters: Record<string, unknown>
}

/** The slice of the browser hands the voice tools need (fakeable in tests). */
export interface VoiceBrowser {
  openUrl(url: string): Promise<string>
  screenshot(): Promise<Buffer>
}

/** The slice of the desktop hands the voice tools need (fakeable in tests). */
export interface VoiceDesktop {
  click(x: number, y: number, opts?: { button?: MouseButton; double?: boolean }): Promise<string>
  scroll(x: number, y: number, notches: number): Promise<string>
  type(text: string): Promise<string>
  press(key: string): Promise<string>
  holdKey(key: string, ms?: number): Promise<string>
  focusWindow(titleSubstring: string): Promise<string>
  screenshot(): Promise<Buffer>
}

export interface VoiceDeps {
  log: SessionLog
  browser?: VoiceBrowser
  desktop?: VoiceDesktop
  /** Injectable for tests; defaults to Savant recall over the whole log. */
  recallQuestion?: (log: SessionLog, question: string) => Promise<RecallResult>
}

export const VOICE_TOOLS: VoiceToolDeclaration[] = [
  {
    name: "look",
    description:
      "Take a screenshot and see it. Use target \"screen\" for the whole desktop, \"browser\" for the current browser page. Say only what is actually visible.",
    parameters: {
      type: "object",
      properties: {
        target: { type: "string", enum: ["screen", "browser"], description: "What to capture. Default \"screen\"." },
        question: { type: "string", description: "What you want to know about what you see, in one short sentence." },
      },
    },
  },
  {
    name: "act",
    description:
      "Act on the desktop: click, scroll, type, press or hold a key, or focus a window by title. Coordinates are screen pixels. Prefer open_url inside the browser.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["click", "scroll", "type", "press", "hold", "focus"],
          description: "What to do.",
        },
        x: { type: "integer", description: "Screen x for click/scroll." },
        y: { type: "integer", description: "Screen y for click/scroll." },
        button: { type: "string", enum: ["left", "right", "middle"], description: "Mouse button for click. Default \"left\"." },
        double: { type: "boolean", description: "Double-click instead of a single click." },
        notches: { type: "integer", description: "Scroll notches for scroll; positive scrolls down." },
        text: { type: "string", description: "Text to type, for type." },
        key: { type: "string", description: "Key or chord for press/hold, e.g. Enter, F5, ctrl+a." },
        ms: { type: "integer", description: "How long to hold the key, for hold. Default 1000." },
        title: { type: "string", description: "Words from a window title, for focus." },
      },
      required: ["action"],
    },
  },
  {
    name: "open_url",
    description: "Open a URL in the real Chrome window and come back with the page title.",
    parameters: {
      type: "object",
      properties: { url: { type: "string", description: "Full http(s) URL to open." } },
      required: ["url"],
    },
  },
  {
    name: "ask",
    description:
      "Ask the memory of this session: the whole log goes to SubQ Savant in one request and the answer cites entry ids. Use it for anything that happened earlier in the session. This can take a while.",
    parameters: {
      type: "object",
      properties: { question: { type: "string", description: "What you want to know about the session." } },
      required: ["question"],
    },
  },
  {
    name: "note",
    description: "Write something into the session log on purpose, so it is remembered verbatim later.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "The exact text to keep." },
        kind: { type: "string", enum: ["note", "decision"], description: "What kind of entry. Default \"note\"." },
      },
      required: ["text"],
    },
  },
]

function reqString(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`tool call is missing a usable "${key}" (want a non-empty string)`)
  }
  return value
}

function optString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  return typeof value === "string" && value.trim().length > 0 ? value : undefined
}

function reqInt(args: Record<string, unknown>, key: string): number {
  const value = args[key]
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error(`tool call is missing a usable "${key}" (want an integer)`)
  }
  return value
}

function optEnum(args: Record<string, unknown>, key: string, allowed: readonly string[]): string | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new Error(`"${key}" must be one of: ${allowed.join(", ")}`)
  }
  return value
}

async function look(deps: VoiceDeps, args: Record<string, unknown>): Promise<VoiceToolResult> {
  const target = optEnum(args, "target", ["screen", "browser"]) ?? "screen"
  const question = optString(args, "question")
  const buffer =
    target === "browser" ? await (deps.browser ?? (await loadBrowser())).screenshot() : await (deps.desktop ?? (await loadDesktop())).screenshot()
  // writeBlob names the file for the next entry id, so append right after.
  const blob = await deps.log.writeBlob(buffer)
  const entry = await deps.log.append({
    kind: "screen",
    source: "voice",
    text: `look (${target})${question ? `: ${question}` : ""}`,
    blob,
  })
  return {
    output: { text: `${target} screenshot captured as log entry ${entry.id}`, entryId: entry.id, mimeType: "image/png" },
    image: { data: buffer.toString("base64"), mimeType: "image/png" },
  }
}

async function loadBrowser(): Promise<VoiceBrowser> {
  const { BrowserHands } = await import("../hands/browser.js")
  return new BrowserHands()
}

async function loadDesktop(): Promise<VoiceDesktop> {
  const { DesktopHands } = await import("../hands/desktop.js")
  return new DesktopHands()
}

async function act(deps: VoiceDeps, args: Record<string, unknown>): Promise<VoiceToolResult> {
  const action = optEnum(args, "action", ["click", "scroll", "type", "press", "hold", "focus"])
  if (!action) throw new Error('tool call is missing "action"')
  const desktop = deps.desktop ?? (await loadDesktop())
  let text = ""
  switch (action) {
    case "click": {
      const button = optEnum(args, "button", ["left", "right", "middle"]) as MouseButton | undefined
      text = await desktop.click(reqInt(args, "x"), reqInt(args, "y"), { button, double: args.double === true })
      break
    }
    case "scroll":
      text = await desktop.scroll(reqInt(args, "x"), reqInt(args, "y"), reqInt(args, "notches"))
      break
    case "type":
      text = await desktop.type(reqString(args, "text"))
      break
    case "press":
      text = await desktop.press(reqString(args, "key"))
      break
    case "hold": {
      const ms = args.ms === undefined ? undefined : reqInt(args, "ms")
      text = await desktop.holdKey(reqString(args, "key"), ms)
      break
    }
    case "focus":
      text = await desktop.focusWindow(reqString(args, "title"))
      break
  }
  return { output: { text } }
}

async function openUrl(deps: VoiceDeps, args: Record<string, unknown>): Promise<VoiceToolResult> {
  const url = reqString(args, "url").trim()
  if (!/^https?:\/\//i.test(url)) throw new Error(`not a usable URL: ${url} (want http:// or https://)`)
  const browser = deps.browser ?? (await loadBrowser())
  return { output: { text: await browser.openUrl(url) } }
}

async function askMemory(deps: VoiceDeps, args: Record<string, unknown>): Promise<VoiceToolResult> {
  const question = reqString(args, "question")
  const recallQuestion = deps.recallQuestion ?? ((log, q) => recall(log, q))
  const result = await recallQuestion(deps.log, question)
  return {
    output: {
      text: result.answer,
      promptTokens: result.promptTokens,
      model: result.model,
      entries: deps.log.all().length,
    },
  }
}

async function note(deps: VoiceDeps, args: Record<string, unknown>): Promise<VoiceToolResult> {
  const kind = (optEnum(args, "kind", ["note", "decision"]) ?? "note") as "note" | "decision"
  const entry = await deps.log.append({ kind, source: "voice", text: reqString(args, "text") })
  return { output: { text: `noted ${entry.id}`, entryId: entry.id } }
}

const HANDLERS: Record<string, (deps: VoiceDeps, args: Record<string, unknown>) => Promise<VoiceToolResult>> = {
  look,
  act,
  open_url: openUrl,
  ask: askMemory,
  note,
}

/**
 * Run one voice tool call. Handler failures (a refused permission, a bad
 * argument, a missing key) come back as `{ error }` output instead of
 * throwing, so the voice engine can speak the problem and carry on.
 */
export async function dispatchVoiceTool(deps: VoiceDeps, call: VoiceToolCall): Promise<VoiceToolResult> {
  const args = call.args ?? {}
  const handler = HANDLERS[call.name]
  await deps.log.append({
    kind: "tool_call",
    source: "voice",
    text: `${call.name} ${JSON.stringify(args)}`,
  }).catch(() => {})
  if (!handler) {
    const output = { error: `unknown voice tool "${call.name}" (known: ${Object.keys(HANDLERS).join(", ")})` }
    await deps.log.append({ kind: "tool_result", source: "voice", text: `${call.name} -> ${output.error}` }).catch(() => {})
    return { output }
  }
  try {
    const result = await handler(deps, args)
    // `note` already wrote its own entry; a second result entry would bury it.
    if (call.name !== "note") {
      const shown = typeof result.output.text === "string" ? result.output.text : JSON.stringify(result.output)
      await deps.log.append({ kind: "tool_result", source: "voice", text: `${call.name} -> ${shown}` }).catch(() => {})
    }
    return result
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await deps.log.append({ kind: "tool_result", source: "voice", text: `${call.name} -> error: ${message}` }).catch(() => {})
    return { output: { error: message } }
  }
}
