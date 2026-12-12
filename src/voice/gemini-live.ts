import { VOICE_TOOLS, type VoiceToolCall, type VoiceToolDeclaration, type VoiceToolResult } from "./tools.js"

/**
 * Gemini Live wire shape for the voice tools (milestone 8/9, the pure parts).
 *
 * The live socket itself - mic in, audio out, screen frames, barge-in -
 * already exists in the OpenCode adapter (adapters/opencode/src/voice/
 * gemini.ts) and stays there per locked decision 4. What the core owns is:
 * the declarations Gemini accepts, the function responses it expects back,
 * and the interaction rules. Conversion mirrors the adapter: Gemini wants
 * an OpenAPI subset with upper-case types and no additionalProperties.
 */

export interface GeminiDeclaration {
  name: string
  description: string
  parameters: Record<string, unknown>
  /** BLOCKING: the model waits for the result. NON_BLOCKING: it may talk on. */
  behavior: "BLOCKING" | "NON_BLOCKING"
}

/** Savant recall can take a while; the spoken loop must not freeze on it. */
const NON_BLOCKING_TOOLS = new Set(["ask"])

/** Interaction rules copied from the proven Grok persona (plan section 9). */
export const VOICE_SYSTEM_PROMPT = [
  "You are the voice of a coding agent that can see the screen, act on this machine, and remember the whole session.",
  "Call tools silently, and speak only after the result comes back.",
  "For slow work like ask, give one brief acknowledgement first, then report the answer when it arrives.",
  "Never claim to see more than the one screenshot you just took; say plainly when something is unclear or cut off.",
  "Make no promises for later: only say you will do something in the same turn you do it.",
  "Taglish is understood; answer in the language the caller used.",
].join(" ")

/** Gemini's schema dialect wants OBJECT/STRING, not object/string. */
export function upperCaseTypes(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(upperCaseTypes)
  if (typeof schema !== "object" || schema === null) return schema
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(schema)) {
    if (key === "additionalProperties" || key === "strict") continue
    out[key] = key === "type" && typeof value === "string" ? value.toUpperCase() : upperCaseTypes(value)
  }
  return out
}

export function toGeminiDeclaration(tool: VoiceToolDeclaration, allowBlocking = true): GeminiDeclaration {
  return {
    name: tool.name,
    description: tool.description,
    parameters: upperCaseTypes(tool.parameters) as Record<string, unknown>,
    behavior: allowBlocking && !NON_BLOCKING_TOOLS.has(tool.name) ? "BLOCKING" : "NON_BLOCKING",
  }
}

/** The `tools` block for a Gemini Live setup message. */
export function geminiToolBlock(tools: VoiceToolDeclaration[] = VOICE_TOOLS, allowBlocking = true): unknown[] {
  if (tools.length === 0) return []
  return [{ functionDeclarations: tools.map((tool) => toGeminiDeclaration(tool, allowBlocking)) }]
}

/** A Gemini Live function call, as it arrives on the socket. */
export interface GeminiToolCallMessage {
  toolCall?: { functionCalls?: { id?: string; name?: string; args?: Record<string, unknown> }[] }
}

/** Pull the function calls out of one server message, in order. */
export function toolCallsFromMessage(message: GeminiToolCallMessage): VoiceToolCall[] {
  const calls = message.toolCall?.functionCalls ?? []
  const out: VoiceToolCall[] = []
  for (const call of calls) {
    if (!call.name) continue
    out.push({ ...(call.id ? { id: call.id } : {}), name: call.name, args: call.args ?? {} })
  }
  return out
}

/**
 * The toolResponse message for one answered call. A `look` screenshot is not
 * put in here (Gemini function responses are JSON structs); the engine
 * forwards `result.image` as a media frame instead.
 */
export function toFunctionResponseMessage(call: VoiceToolCall, result: VoiceToolResult): unknown {
  return {
    toolResponse: {
      functionResponses: [
        {
          ...(call.id ? { id: call.id } : {}),
          name: call.name,
          response: result.output,
        },
      ],
    },
  }
}
