import type { SessionLog } from "./log.js"
import { renderLog, type RenderOptions } from "./render.js"
import { complete, type SavantOptions } from "./savant.js"

export interface RecallOptions extends SavantOptions {
  render?: RenderOptions
}

export interface RecallResult {
  answer: string
  promptTokens: number
  completionTokens: number
  model: string
  renderedTokens: number
  included: string[]
  pointers: string[]
}

const SYSTEM_PROMPT = [
  "You are the memory of one long-running coding session.",
  "You get the session log in order; every entry has an id like 000123.",
  "Answer from the log only, and cite the ids you used as [000123] after each claim.",
  "If the log does not hold the answer, say so plainly instead of guessing.",
  "Be short and concrete: what was decided, what was tried, what is still open.",
].join("\n")

/**
 * The whole session goes to Savant in one request - no retrieval, no chunks.
 * Entries that are not shown in full are still present as pointers.
 */
export async function recall(log: SessionLog, question: string, opts: RecallOptions = {}): Promise<RecallResult> {
  const { render, ...savantOpts } = opts
  await log.refresh()
  const rendered = renderLog(log.all(), render)

  const reply = await complete(
    [
      { role: "system", content: SYSTEM_PROMPT },
      {
        role: "user",
        content: `Session log (chronological):\n\n${rendered.text}\n\nQuestion: ${question}`,
      },
    ],
    savantOpts,
  )

  return {
    answer: reply.text,
    promptTokens: reply.promptTokens,
    completionTokens: reply.completionTokens,
    model: reply.model,
    renderedTokens: rendered.tokens,
    included: rendered.included,
    pointers: rendered.pointers,
  }
}
