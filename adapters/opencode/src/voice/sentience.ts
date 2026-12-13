/**
 * Sentience bridge for the OpenCode voice plugin's Gemini Live engine.
 *
 * The adapter already owns the socket, the mic and the captions; Sentience
 * owns the memory. This module is the seam between them, kept deliberately
 * small so the plugin still runs when Sentience is not configured:
 *
 * - Tools: the five core voice tools (`note`, `ask`, `open_url`, `act`,
 *   `look`) are declared once in `src/voice/tools.ts`. Here they are only
 *   re-exposed in the adapter's InlineTool shape - schemas are never copied.
 * - Routing: a Gemini Live tool call for one of those names is handed to the
 *   core dispatcher (`createVoiceEngine(...).dispatch`), and
 *   `handleGeminiMessage` answers in Gemini's wire format via
 *   `toFunctionResponseMessage`.
 * - Logging: spoken user/assistant turns are appended to the core
 *   `SessionLog` fire-and-forget. A missing env var, a missing key or a
 *   failed open yields a disabled bridge whose tool calls answer with an
 *   `{ error }` output and whose logging is a no-op - never a crash.
 *
 * Runtime imports are limited to the browser-safe core voice layer
 * (tools/gemini-live/engines). The Node-only `SessionLog` is loaded lazily
 * by `createSentienceBridgeFromEnv`, so importing this module in the GUI
 * bundle cannot pull in `node:fs`.
 */

import { createVoiceEngine, type VoiceEngine } from "../../../../src/voice/engines.js"
import {
  toFunctionResponseMessage,
  toolCallsFromMessage,
  type GeminiDeclaration,
  type GeminiToolCallMessage,
} from "../../../../src/voice/gemini-live.js"
import {
  VOICE_TOOLS,
  type VoiceDeps,
  type VoiceToolDeclaration,
  type VoiceToolResult,
} from "../../../../src/voice/tools.js"
import type { InlineTool, ToolCall } from "./protocol.js"

/** Names of the five Sentience voice tools, taken from the core list. */
export const SENTIENCE_TOOL_NAMES: readonly string[] = VOICE_TOOLS.map((tool) => tool.name)

const SENTIENCE_TOOL_SET = new Set(SENTIENCE_TOOL_NAMES)

/** True for `note`, `ask`, `open_url`, `act` and `look` - nothing else. */
export function isSentienceTool(name: string): boolean {
  return SENTIENCE_TOOL_SET.has(name)
}

/** Adapter timeouts per tool (ms). Metadata only; the schemas stay core-owned. */
const TOOL_TIMEOUT_MS: Record<string, number> = {
  note: 5_000,
  open_url: 30_000,
  act: 30_000,
  look: 60_000,
  ask: 120_000,
}

/**
 * The core declarations in the adapter's InlineTool shape, for the Gemini
 * Live setup. Parameters are the core objects themselves, not copies.
 */
export function sentienceInlineTools(): InlineTool[] {
  return VOICE_TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    timeoutMs: TOOL_TIMEOUT_MS[tool.name] ?? 30_000,
  }))
}

export interface SentienceBridge {
  /** False when no SessionLog could be opened: tools error politely, logging is a no-op. */
  readonly enabled: boolean
  declarations(): VoiceToolDeclaration[]
  geminiDeclarations(allowBlocking?: boolean): GeminiDeclaration[]
  geminiToolBlock(allowBlocking?: boolean): unknown[]
  inlineTools(): InlineTool[]
  isSentienceTool(name: string): boolean
  /**
   * Run one adapter-shaped tool call through the core dispatcher. Returns the
   * dispatcher's output object (what the adapter wraps as the function
   * response `result`); failures come back as `{ error }`, never a throw.
   */
  onTool(call: ToolCall): Promise<unknown>
  /**
   * Answer every Sentience function call in one raw Gemini Live server
   * message, sending each answer in Gemini's wire format via `send`.
   * Non-Sentience calls are left to the adapter's own tool loop.
   */
  handleGeminiMessage(message: GeminiToolCallMessage, send: (message: unknown) => void): Promise<void>
  /**
   * Append one finished spoken turn to the SessionLog. Fire-and-forget:
   * returns immediately, never throws, and a failed append is dropped.
   */
  logTurn(role: "user" | "assistant", text: string): void
  /** Resolves once every append queued so far has settled (successfully or not). */
  flush(): Promise<void>
}

const DISABLED_ERROR = "Sentience memory is not available on this install, so that tool could not run."

function disabledResult(): VoiceToolResult {
  return { output: { error: DISABLED_ERROR } }
}

/**
 * Build a bridge around already-opened core dependencies. Pass `null` (or
 * omit) for the disabled bridge used when Sentience is not configured.
 */
export function createSentienceBridge(deps: VoiceDeps | null = null): SentienceBridge {
  const engine: VoiceEngine | null = deps ? createVoiceEngine(deps) : null
  const pending = new Set<Promise<void>>()

  function trackAppend(text: string, kind: "user" | "assistant"): void {
    if (!deps || text.trim().length === 0) return
    let appended: Promise<unknown>
    try {
      appended = deps.log.append({ kind, source: "voice", text })
    } catch {
      return
    }
    const tracked: Promise<void> = Promise.resolve(appended)
      .then(() => undefined)
      .catch(() => undefined)
    pending.add(tracked)
    void tracked.finally(() => {
      pending.delete(tracked)
    })
  }

  return {
    enabled: engine !== null,
    declarations: () => (engine ? engine.declarations() : []),
    geminiDeclarations: (allowBlocking = true) => (engine ? engine.geminiDeclarations(allowBlocking) : []),
    geminiToolBlock: (allowBlocking = true) => (engine ? engine.geminiToolBlock(allowBlocking) : []),
    inlineTools: () => (engine ? sentienceInlineTools() : []),
    isSentienceTool,

    async onTool(call: ToolCall): Promise<unknown> {
      if (!engine) return disabledResult().output
      if (!isSentienceTool(call.name)) {
        return { error: `unknown Sentience tool "${call.name}" (known: ${SENTIENCE_TOOL_NAMES.join(", ")})` }
      }
      const result = await engine.dispatch({ id: call.id, name: call.name, args: call.parameters ?? {} })
      // A `look` image stays in the log as a blob; the spoken loop gets the
      // text output. (Engines that forward frames use result.image directly.)
      return result.output
    },

    async handleGeminiMessage(message: GeminiToolCallMessage, send: (message: unknown) => void): Promise<void> {
      for (const call of toolCallsFromMessage(message)) {
        if (!isSentienceTool(call.name)) continue
        const result = engine ? await engine.dispatch(call) : disabledResult()
        send(toFunctionResponseMessage(call, result))
      }
    },

    logTurn(role: "user" | "assistant", text: string): void {
      trackAppend(text, role)
    },

    async flush(): Promise<void> {
      await Promise.allSettled([...pending])
    },
  }
}

/**
 * Open the SessionLog the way the core does (SENTIENCE_HOME, else
 * ~/.sentience; SENTIENCE_SESSION, else "default" - empty means unset) and
 * build an enabled bridge. Any failure - no filesystem, a bad path, no
 * core - resolves to the disabled bridge instead of rejecting, so the
 * plugin keeps running without Sentience.
 */
export async function createSentienceBridgeFromEnv(
  env: NodeJS.ProcessEnv = typeof process !== "undefined" ? process.env : {},
): Promise<SentienceBridge> {
  try {
    const [{ SessionLog }, { homedir }, { join }] = await Promise.all([
      import("../../../../src/core/log.js"),
      import("node:os"),
      import("node:path"),
    ])
    const root = env.SENTIENCE_HOME?.trim() || join(homedir(), ".sentience")
    const sessionId = env.SENTIENCE_SESSION?.trim() || "default"
    const log = await SessionLog.open(root, sessionId)
    return createSentienceBridge({ log })
  } catch {
    return createSentienceBridge(null)
  }
}
