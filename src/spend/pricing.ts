/** The `usage` block of an Anthropic Messages API response. */
export interface AnthropicUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

/**
 * USD per million tokens, which is also micro-dollars per token.
 * https://platform.claude.com/docs/en/about-claude/pricing (cacheWrite is the
 * 5-minute TTL, the only one this app uses.)
 */
const PRICES: Readonly<Record<string, { input: number; output: number; cacheWrite: number; cacheRead: number }>> = {
  "claude-sonnet-4-6": { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
};

/** What a response cost, rounded up to a whole micro-dollar; null when it cannot be priced. */
export function costMicroUsd(model: string, usage: AnthropicUsage | null): number | null {
  const price = PRICES[model];
  if (!price || !usage) return null;
  const cost =
    usage.input_tokens * price.input +
    usage.output_tokens * price.output +
    (usage.cache_creation_input_tokens ?? 0) * price.cacheWrite +
    (usage.cache_read_input_tokens ?? 0) * price.cacheRead;
  return Number.isFinite(cost) && cost >= 0 ? Math.ceil(cost) : null;
}
