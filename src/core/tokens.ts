/** Rough token estimate: ~4 characters per token. Exact counts come from the API usage. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4)
}
