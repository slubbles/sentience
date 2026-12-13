/**
 * Window half of the Sentience voice bridge.
 *
 * This file runs inside OpenCode's GUI bundle, which may only require the
 * modules the app shares. So it imports types only and reaches the core
 * through the plugin server's `sentience` RPC (see sentience-host.ts). It
 * returns the same SentienceBridge shape the Gemini engine already takes.
 */

import type { SentienceBridge } from "./sentience"
import type { InlineTool, ToolCall } from "./protocol"
import type { SentienceInfo } from "./sentience-host"

/** One call of the `sentience` RPC: an action plus a JSON payload, answered as JSON. */
export type SentienceRpc = (input: { action: string; payload?: string }) => Promise<{ json: string }>

const DISABLED_ERROR = "Sentience memory is not available on this install, so that tool could not run."

async function ask(rpc: SentienceRpc, action: string, payload?: unknown): Promise<unknown> {
  const reply = await rpc(payload === undefined ? { action } : { action, payload: JSON.stringify(payload) })
  return reply.json ? (JSON.parse(reply.json) as unknown) : undefined
}

/**
 * Ask the server what Sentience offers and build a bridge around it. Any
 * failure resolves to a disabled bridge, never a rejection.
 */
export async function createSentienceClient(rpc: SentienceRpc): Promise<SentienceBridge> {
  let info: SentienceInfo
  try {
    info = (await ask(rpc, "info")) as SentienceInfo
    if (!info || typeof info !== "object") throw new Error("no info")
  } catch {
    info = {
      enabled: false,
      tools: [],
      declarations: [],
      geminiBlocking: [],
      geminiNonBlocking: [],
      toolBlockBlocking: [],
      toolBlockNonBlocking: [],
    }
  }
  const enabled = info.enabled === true
  const tools: InlineTool[] = enabled ? info.tools : []
  const names = new Set(enabled ? (info.declarations as Array<{ name: string }>).map((tool) => tool.name) : [])
  const pending = new Set<Promise<void>>()
  type Bridge = SentienceBridge

  return {
    enabled,
    declarations: () => info.declarations as ReturnType<Bridge["declarations"]>,
    geminiDeclarations: (allowBlocking = true) =>
      (allowBlocking ? info.geminiBlocking : info.geminiNonBlocking) as ReturnType<Bridge["geminiDeclarations"]>,
    geminiToolBlock: (allowBlocking = true) => (allowBlocking ? info.toolBlockBlocking : info.toolBlockNonBlocking),
    inlineTools: () => tools.map((tool) => ({ ...tool })),
    isSentienceTool: (name: string) => names.has(name),

    async onTool(call: ToolCall): Promise<unknown> {
      if (!enabled) return { error: DISABLED_ERROR }
      try {
        return await ask(rpc, "tool", { id: call.id, name: call.name, parameters: call.parameters ?? {} })
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    },

    async handleGeminiMessage(message, send): Promise<void> {
      if (!enabled) return
      const reply = (await ask(rpc, "gemini", { message }).catch(() => undefined)) as { messages?: unknown[] } | undefined
      for (const item of reply?.messages ?? []) send(item)
    },

    logTurn(role: "user" | "assistant", text: string): void {
      if (!enabled || text.trim().length === 0) return
      const tracked: Promise<void> = ask(rpc, "log", { role, text })
        .then(() => undefined)
        .catch(() => undefined)
      pending.add(tracked)
      void tracked.finally(() => pending.delete(tracked))
    },

    async flush(): Promise<void> {
      await Promise.allSettled([...pending])
      if (enabled) await ask(rpc, "flush").catch(() => undefined)
    },
  }
}
