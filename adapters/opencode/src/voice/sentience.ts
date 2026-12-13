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
 *
 * Outside this repo the relative core imports above do not resolve, so
 * `createSentienceBridgeFromEnv` also honours `SENTIENCE_CORE_PATH` (a
 * Sentience checkout or its `dist` folder) and loads the same core modules
 * from there. Any load failure there resolves to the disabled bridge.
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
 * The core pieces the bridge needs. Inside this repo they are the static
 * imports above; with `SENTIENCE_CORE_PATH` set they are the same modules
 * loaded from that checkout/`dist` instead (see `loadSentienceCore`).
 */
interface SentienceCore {
  tools: readonly VoiceToolDeclaration[]
  createEngine: (deps: VoiceDeps) => VoiceEngine
  toFunctionResponseMessage: typeof toFunctionResponseMessage
  toolCallsFromMessage: typeof toolCallsFromMessage
}

const STATIC_CORE: SentienceCore = {
  tools: VOICE_TOOLS,
  createEngine: createVoiceEngine,
  toFunctionResponseMessage,
  toolCallsFromMessage,
}

function inlineToolsFor(tools: readonly VoiceToolDeclaration[]): InlineTool[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    timeoutMs: TOOL_TIMEOUT_MS[tool.name] ?? 30_000,
  }))
}

/**
 * Build a bridge around already-opened core dependencies. Pass `null` (or
 * omit) for the disabled bridge used when Sentience is not configured.
 */
export function createSentienceBridge(deps: VoiceDeps | null = null): SentienceBridge {
  return buildBridge(deps, STATIC_CORE)
}

function buildBridge(deps: VoiceDeps | null, core: SentienceCore): SentienceBridge {
  const engine: VoiceEngine | null = deps ? core.createEngine(deps) : null
  const toolNames = core.tools.map((tool) => tool.name)
  const toolSet = new Set(toolNames)
  const isCoreTool = (name: string): boolean => toolSet.has(name)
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
    inlineTools: () => (engine ? inlineToolsFor(core.tools) : []),
    isSentienceTool: isCoreTool,

    async onTool(call: ToolCall): Promise<unknown> {
      if (!engine) return disabledResult().output
      if (!isCoreTool(call.name)) {
        return { error: `unknown Sentience tool "${call.name}" (known: ${toolNames.join(", ")})` }
      }
      const result = await engine.dispatch({ id: call.id, name: call.name, args: call.parameters ?? {} })
      // A `look` image stays in the log as a blob; the spoken loop gets the
      // text output. (Engines that forward frames use result.image directly.)
      return result.output
    },

    async handleGeminiMessage(message: GeminiToolCallMessage, send: (message: unknown) => void): Promise<void> {
      for (const call of core.toolCallsFromMessage(message)) {
        if (!isCoreTool(call.name)) continue
        const result = engine ? await engine.dispatch(call) : disabledResult()
        send(core.toFunctionResponseMessage(call, result))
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

interface PathHelpers {
  join: (...parts: string[]) => string
  basename: (path: string) => string
  resolve: (path: string) => string
  pathToFileURL: (path: string) => URL
}

interface LoadedSentienceCore {
  core: SentienceCore
  openLog: (root: string, sessionId: string) => Promise<VoiceDeps["log"]>
}

/**
 * Load the core modules from a checkout or a `dist` folder. A `dist` path
 * is used as-is; anything else is tried as `<path>/dist`, then `<path>/src`,
 * then `<path>` itself (so a `src` folder also works). Built `.js` modules
 * are preferred, with `.ts` as a fallback for running under a TS loader.
 * Returns `null` when no candidate loads, so the caller can stay disabled.
 */
async function loadSentienceCore(corePath: string, path: PathHelpers): Promise<LoadedSentienceCore | null> {
  const bases =
    path.basename(corePath) === "dist"
      ? [corePath]
      : [path.join(corePath, "dist"), path.join(corePath, "src"), corePath]
  for (const base of bases) {
    for (const ext of ["js", "ts"]) {
      try {
        const spec = (rel: string) => path.pathToFileURL(path.join(base, rel)).href
        const [engines, geminiLive, tools, logModule] = await Promise.all([
          import(spec(`voice/engines.${ext}`)),
          import(spec(`voice/gemini-live.${ext}`)),
          import(spec(`voice/tools.${ext}`)),
          import(spec(`core/log.${ext}`)),
        ])
        if (
          typeof engines.createVoiceEngine !== "function" ||
          !Array.isArray(tools.VOICE_TOOLS) ||
          typeof geminiLive.toolCallsFromMessage !== "function" ||
          typeof geminiLive.toFunctionResponseMessage !== "function" ||
          typeof logModule.SessionLog?.open !== "function"
        ) {
          continue
        }
        return {
          core: {
            tools: tools.VOICE_TOOLS,
            createEngine: engines.createVoiceEngine,
            toFunctionResponseMessage: geminiLive.toFunctionResponseMessage,
            toolCallsFromMessage: geminiLive.toolCallsFromMessage,
          },
          openLog: (root, sessionId) => logModule.SessionLog.open(root, sessionId),
        }
      } catch {
        // Try the next candidate; a miss here must never break the turn.
      }
    }
  }
  return null
}

/**
 * Open the SessionLog the way the core does (SENTIENCE_HOME, else
 * ~/.sentience; SENTIENCE_SESSION, else "default" - empty means unset) and
 * build an enabled bridge. When SENTIENCE_CORE_PATH is set (empty means
 * unset), the core is loaded from that checkout or `dist` folder instead of
 * the in-repo relative imports. Any failure - no filesystem, a bad path, no
 * core - resolves to the disabled bridge instead of rejecting, so the
 * plugin keeps running without Sentience.
 */
export async function createSentienceBridgeFromEnv(
  env: NodeJS.ProcessEnv = typeof process !== "undefined" ? process.env : {},
): Promise<SentienceBridge> {
  try {
    const [{ homedir }, pathModule, urlModule] = await Promise.all([
      import("node:os"),
      import("node:path"),
      import("node:url"),
    ])
    const { join } = pathModule
    const root = env.SENTIENCE_HOME?.trim() || join(homedir(), ".sentience")
    const sessionId = env.SENTIENCE_SESSION?.trim() || "default"
    const corePath = env.SENTIENCE_CORE_PATH?.trim()
    if (corePath) {
      const loaded = await loadSentienceCore(pathModule.resolve(corePath), {
        join: pathModule.join,
        basename: pathModule.basename,
        resolve: pathModule.resolve,
        pathToFileURL: urlModule.pathToFileURL,
      })
      if (!loaded) return createSentienceBridge(null)
      const log = await loaded.openLog(root, sessionId)
      return buildBridge({ log }, loaded.core)
    }
    const { SessionLog } = await import("../../../../src/core/log.js")
    const log = await SessionLog.open(root, sessionId)
    return createSentienceBridge({ log })
  } catch {
    return createSentienceBridge(null)
  }
}
