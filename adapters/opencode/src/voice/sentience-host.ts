/**
 * Server half of the Sentience voice bridge.
 *
 * OpenCode's GUI loader only lets a window bundle require the modules the app
 * shares (solid-js, effect and the plugin gui/rpc entries). The Sentience core
 * needs Node (the append-only SessionLog, the browser hands), so it lives
 * here, in the plugin server, and the window reaches it through the
 * `sentience` RPC (see sentience-client.ts).
 *
 * The core is loaded lazily, once, from the first place that has it:
 * SENTIENCE_CORE_PATH, then this checkout's root, then ~/sentience. Each
 * place is tried as <path>/dist, <path>/src, then <path>. Any failure leaves
 * a disabled host whose tools answer with an { error } output and whose
 * logging is a no-op, so the plugin keeps running without Sentience.
 */

import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { InlineTool } from "./protocol.js"

export type SentienceAction = "info" | "tool" | "log" | "flush" | "gemini"

export interface SentienceInfo {
  enabled: boolean
  /** Where the core was loaded from, when it was. */
  corePath?: string
  root?: string
  session?: string
  tools: InlineTool[]
  declarations: unknown[]
  geminiBlocking: unknown[]
  geminiNonBlocking: unknown[]
  toolBlockBlocking: unknown[]
  toolBlockNonBlocking: unknown[]
}

export interface SentienceHost {
  handle(action: string, payload?: unknown): Promise<unknown>
}

/** Adapter timeouts per tool (ms). Metadata only; the schemas stay core-owned. */
const TOOL_TIMEOUT_MS: Record<string, number> = {
  note: 5_000,
  open_url: 30_000,
  act: 30_000,
  look: 60_000,
  ask: 120_000,
}

const DISABLED_ERROR = "Sentience memory is not available on this install, so that tool could not run."

interface ToolDeclaration {
  name: string
  description: string
  parameters: Record<string, unknown>
}

interface ToolCallShape {
  id: string
  name: string
  args: Record<string, unknown>
}

interface Engine {
  declarations(): ToolDeclaration[]
  geminiDeclarations(allowBlocking?: boolean): unknown[]
  geminiToolBlock(allowBlocking?: boolean): unknown[]
  dispatch(call: ToolCallShape): Promise<{ output: unknown }>
}

interface LogLike {
  append(input: { kind: string; source: string; text: string }): Promise<unknown>
}

interface LoadedCore {
  path: string
  tools: ToolDeclaration[]
  createEngine(deps: { log: LogLike }): Engine
  toolCallsFromMessage(message: unknown): ToolCallShape[]
  toFunctionResponseMessage(call: ToolCallShape, result: { output: unknown }): unknown
  openLog(root: string, sessionId: string): Promise<LogLike>
}

interface Ready {
  info: SentienceInfo
  engine: Engine | null
  core: LoadedCore | null
  log: LogLike | null
}

/** Where to look for the core, in order, without duplicates. */
export function coreCandidates(env: Record<string, string | undefined>): string[] {
  const list: string[] = []
  const configured = env.SENTIENCE_CORE_PATH?.trim()
  if (configured) list.push(resolve(configured))
  try {
    // adapters/opencode/src/voice -> the checkout root.
    list.push(resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", ".."))
  } catch {
    // No file URL (bundled); skip the checkout guess.
  }
  list.push(join(homedir(), "sentience"))
  return [...new Set(list)]
}

async function loadCore(corePath: string): Promise<LoadedCore | null> {
  const bases = basename(corePath) === "dist" ? [corePath] : [join(corePath, "dist"), join(corePath, "src"), corePath]
  for (const base of bases) {
    for (const ext of ["js", "ts"]) {
      try {
        const spec = (rel: string) => pathToFileURL(join(base, rel)).href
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
          path: base,
          tools: tools.VOICE_TOOLS,
          createEngine: engines.createVoiceEngine,
          toolCallsFromMessage: geminiLive.toolCallsFromMessage,
          toFunctionResponseMessage: geminiLive.toFunctionResponseMessage,
          openLog: (root, sessionId) => logModule.SessionLog.open(root, sessionId),
        }
      } catch {
        // Try the next candidate; a miss here must never break a call.
      }
    }
  }
  return null
}

function disabledInfo(): SentienceInfo {
  return {
    enabled: false,
    tools: [],
    declarations: [],
    geminiBlocking: [],
    geminiNonBlocking: [],
    toolBlockBlocking: [],
    toolBlockNonBlocking: [],
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

export function createSentienceHost(
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
): SentienceHost {
  let ready: Promise<Ready> | undefined
  const pending = new Set<Promise<void>>()

  const open = async (): Promise<Ready> => {
    try {
      const root = env.SENTIENCE_HOME?.trim() || join(homedir(), ".sentience")
      const session = env.SENTIENCE_SESSION?.trim() || "default"
      for (const candidate of coreCandidates(env)) {
        const core = await loadCore(candidate)
        if (!core) continue
        const log = await core.openLog(root, session)
        const engine = core.createEngine({ log })
        const declarations = engine.declarations()
        return {
          core,
          engine,
          log,
          info: {
            enabled: true,
            corePath: core.path,
            root,
            session,
            tools: declarations.map((tool) => ({
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
              timeoutMs: TOOL_TIMEOUT_MS[tool.name] ?? 30_000,
            })) as InlineTool[],
            declarations,
            geminiBlocking: engine.geminiDeclarations(true),
            geminiNonBlocking: engine.geminiDeclarations(false),
            toolBlockBlocking: engine.geminiToolBlock(true),
            toolBlockNonBlocking: engine.geminiToolBlock(false),
          },
        }
      }
    } catch {
      // Fall through to the disabled host.
    }
    return { core: null, engine: null, log: null, info: disabledInfo() }
  }

  const get = (): Promise<Ready> => (ready ??= open())

  return {
    async handle(action: string, payload?: unknown): Promise<unknown> {
      const input = asRecord(payload)
      const state = await get()
      switch (action) {
        case "info":
          return state.info
        case "tool": {
          const name = typeof input.name === "string" ? input.name : ""
          const id = typeof input.id === "string" ? input.id : ""
          if (!state.engine) return { error: DISABLED_ERROR }
          const known = (state.info.declarations as ToolDeclaration[]).map((tool) => tool.name)
          if (!known.includes(name)) {
            return { error: `unknown Sentience tool "${name}" (known: ${known.join(", ")})` }
          }
          try {
            const result = await state.engine.dispatch({ id, name, args: asRecord(input.parameters) })
            return result.output
          } catch (error) {
            return { error: error instanceof Error ? error.message : String(error) }
          }
        }
        case "log": {
          const role = input.role === "assistant" ? "assistant" : "user"
          const text = typeof input.text === "string" ? input.text : ""
          if (!state.log || text.trim().length === 0) return { ok: false }
          const log = state.log
          const tracked: Promise<void> = Promise.resolve()
            .then(() => log.append({ kind: role, source: "voice", text }))
            .then(() => undefined)
            .catch(() => undefined)
          pending.add(tracked)
          void tracked.finally(() => pending.delete(tracked))
          return { ok: true }
        }
        case "flush":
          await Promise.allSettled([...pending])
          return { ok: true }
        case "gemini": {
          const messages: unknown[] = []
          if (!state.core) return { messages }
          const known = new Set((state.info.declarations as ToolDeclaration[]).map((tool) => tool.name))
          for (const call of state.core.toolCallsFromMessage(input.message ?? {})) {
            if (!known.has(call.name)) continue
            const result = state.engine
              ? await state.engine.dispatch(call).catch((error: unknown) => ({
                  output: { error: error instanceof Error ? error.message : String(error) },
                }))
              : { output: { error: DISABLED_ERROR } }
            messages.push(state.core.toFunctionResponseMessage(call, result))
          }
          return { messages }
        }
        default:
          return { error: `unknown Sentience action "${action}"` }
      }
    },
  }
}
