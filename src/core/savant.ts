export interface Message {
  role: "system" | "user" | "assistant"
  content: string
}

export interface SavantOptions {
  apiKey?: string
  baseUrl?: string
  model?: string
  maxTokens?: number
  reasoningEffort?: "low" | "high" | "max"
  timeoutMs?: number
}

export interface SavantReply {
  text: string
  promptTokens: number
  completionTokens: number
  model: string
}

const DEFAULT_BASE_URL = "https://api.subq.ai/v1"
const DEFAULT_MODEL = "subq-savant-1.4"

export function apiKeyFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const key = env.SUBQ_API_KEY
  if (!key) throw new Error("SUBQ_API_KEY is not set (put it in .env or the environment)")
  return key
}

/**
 * One chat-completions call to SubQ. Savant always reasons and fixes
 * temperature at 1, so temperature is never sent (any other value is a 400).
 */
export async function complete(messages: Message[], opts: SavantOptions = {}): Promise<SavantReply> {
  const baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "")
  const model = opts.model ?? DEFAULT_MODEL
  const body: Record<string, unknown> = { model, messages }
  if (opts.maxTokens) body.max_tokens = opts.maxTokens
  if (opts.reasoningEffort) body.reasoning_effort = opts.reasoningEffort

  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${opts.apiKey ?? apiKeyFromEnv()}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 600_000),
  })

  if (!res.ok) {
    const detail = (await res.text()).slice(0, 500)
    throw new Error(`SubQ API ${res.status}: ${detail}`)
  }

  const json = (await res.json()) as {
    model?: string
    choices?: { message?: { content?: string } }[]
    usage?: { prompt_tokens?: number; completion_tokens?: number }
  }

  return {
    text: json.choices?.[0]?.message?.content ?? "",
    promptTokens: json.usage?.prompt_tokens ?? 0,
    completionTokens: json.usage?.completion_tokens ?? 0,
    model: json.model ?? model,
  }
}
