/** The `usage` block of an Anthropic Messages API response. */
export interface AnthropicUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

/** USD per million tokens (equivalently micro-dollars per token). */
export interface ModelPrice {
  readonly input: number;
  readonly output: number;
  readonly cacheWrite: number;
  readonly cacheRead: number;
}

/**
 * USD per million tokens, which is also micro-dollars per token.
 * https://platform.claude.com/docs/en/about-claude/pricing (cacheWrite is the
 * 5-minute TTL, the only one this app uses; Sonnet 4.6 stays for rollback.)
 */
const PRICES: Readonly<Record<string, ModelPrice>> = {
  "claude-sonnet-4-6": { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  "claude-sonnet-5-6": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  "claude-opus-5-6": { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
};

/** Worst-case prompt length expected on one call (tool schema + system + prior turns + sources). */
export const WORST_CASE_INPUT_TOKENS = 4_000;

/** Looks up a model's price; throws if the model is missing from the table (never books a guess). */
export function priceForModel(model: string): ModelPrice {
  const price = PRICES[model];
  if (!price) {
    throw new Error(`Unknown model "${model}": add its pricing to src/spend/pricing.ts before using it.`);
  }
  return price;
}

/**
 * Worst-case single-attempt reserve for a model at its declared `maxTokens`,
 * derived from `PRICES` (4k input at cache-write rate + full `maxTokens` output).
 */
export function attemptReserveMicroUsd(model: string, maxTokens: number): number {
  const price = priceForModel(model);
  return Math.ceil(WORST_CASE_INPUT_TOKENS * price.cacheWrite + maxTokens * price.output);
}

/**
 * What a response cost, rounded up to a whole micro-dollar; null when usage is missing.
 * Throws if `model` is not in the price table.
 */
export function costMicroUsd(model: string, usage: AnthropicUsage | null): number | null {
  const price = priceForModel(model);
  if (!usage) return null;
  const cost =
    usage.input_tokens * price.input +
    usage.output_tokens * price.output +
    (usage.cache_creation_input_tokens ?? 0) * price.cacheWrite +
    (usage.cache_read_input_tokens ?? 0) * price.cacheRead;
  return Number.isFinite(cost) && cost >= 0 ? Math.ceil(cost) : null;
}
