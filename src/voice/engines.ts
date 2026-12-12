import { geminiToolBlock, toGeminiDeclaration, type GeminiDeclaration } from "./gemini-live.js"
import {
  VOICE_TOOLS,
  dispatchVoiceTool,
  type VoiceDeps,
  type VoiceToolCall,
  type VoiceToolDeclaration,
  type VoiceToolResult,
} from "./tools.js"

/**
 * The swappable voice engine seam (amended milestone 10, locked decision 4).
 *
 * The core ships one engine: the tool declarations above, routed to the
 * memory core and the hands. Per-agent engines (Gemini Live in OpenCode, the
 * existing Grok/GPT config in Hermes) implement this same interface around
 * their own socket/audio loop and reuse the dispatcher, so the tools behave
 * identically whichever ears the agent is wearing.
 */
export interface VoiceEngine {
  readonly id: string
  /** Tools authored once, in the engine-neutral lowercase schema shape. */
  declarations(): VoiceToolDeclaration[]
  /** The same tools in Gemini Live's declaration dialect. */
  geminiDeclarations(allowBlocking?: boolean): GeminiDeclaration[]
  /** The `tools` block for a Gemini Live setup message. */
  geminiToolBlock(allowBlocking?: boolean): unknown[]
  /** Run one spoken tool call; failures come back as `{ error }` output. */
  dispatch(call: VoiceToolCall): Promise<VoiceToolResult>
}

export function createVoiceEngine(deps: VoiceDeps): VoiceEngine {
  return {
    id: "core",
    declarations: () => VOICE_TOOLS,
    geminiDeclarations: (allowBlocking = true) => VOICE_TOOLS.map((tool) => toGeminiDeclaration(tool, allowBlocking)),
    geminiToolBlock: (allowBlocking = true) => geminiToolBlock(VOICE_TOOLS, allowBlocking),
    dispatch: (call) => dispatchVoiceTool(deps, call),
  }
}
