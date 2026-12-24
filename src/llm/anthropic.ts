import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import type { AnthropicUsage } from "../spend/pricing";

/**
 * The model's response could not be turned into a valid tool call — either no
 * `tool_use` block came back, or its input failed schema validation. Retrying
 * WITH a corrective reminder can plausibly fix this, so the generated wrappers
 * do exactly that (and only for this error).
 */
export class MalformedToolCallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MalformedToolCallError";
  }
}

/**
 * The Anthropic API call itself failed — an HTTP error (rate limit, overload,
 * server error). A "your last response wasn't a valid tool call" reminder can't
 * fix this, so callers must NOT retry it as if the model misbehaved and must
 * NEVER fabricate a structured result (e.g. a canned verdict) from it.
 */
export class AnthropicTransportError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "AnthropicTransportError";
  }
}

export interface AnthropicMessage {
  role: "user" | "assistant";
  content: string;
}

/**
 * Told about every API attempt that may have been billed, before its content is
 * looked at, so a malformed (and then retried) reply is counted too. `usage` is
 * null when the cost is unknown.
 */
export type UsageHook = (model: string, usage: AnthropicUsage | null) => Promise<void>;

/**
 * A single system-prompt block. Use `cache_control: { type: "ephemeral" }`
 * to opt into Anthropic prompt caching (5-minute TTL) for the block.
 * https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching
 */
export type SystemBlock = {
  type: "text";
  text: string;
  cache_control?: { type: "ephemeral" };
};

const API_URL = "https://api.anthropic.com/v1/messages";

export interface CompleteStructuredParams<T> {
  apiKey: string;
  system: string | SystemBlock[];
  messages: AnthropicMessage[];
  /** Model id. No default here: the generated toolcall wrappers pass the toolcall's @model. */
  model: string;
  /** max_tokens. No default here: the generated toolcall wrappers pass the toolcall's @maxTokens. */
  maxTokens: number;
  /** injectable for tests; defaults to global fetch */
  fetchImpl?: typeof fetch;
  /** Records what each attempt cost. */
  onUsage?: UsageHook;
  /** Tool name; Anthropic emits a tool_use block with this name. */
  toolName: string;
  /** Tool description shown to the model (kept short — the schema does the heavy lifting). */
  toolDescription?: string;
  /** Zod schema; converted to JSON Schema for input_schema, then re-applied to validate the returned input. */
  toolSchema: z.ZodType<T>;
}

export async function completeStructured<T>(params: CompleteStructuredParams<T>): Promise<T> {
  const doFetch = params.fetchImpl ?? fetch;
  const inputSchema = zodToJsonSchema(params.toolSchema, { target: "jsonSchema7" });
  // Once the request is on its way it may be billed, whatever comes back.
  const costUnknown = async (err: unknown): Promise<never> => {
    await params.onUsage?.(params.model, null);
    throw err;
  };
  const res = await doFetch(API_URL, {
    method: "POST",
    headers: {
      "x-api-key": params.apiKey,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: params.model,
      max_tokens: params.maxTokens,
      system: params.system,
      messages: params.messages,
      tools: [{
        name: params.toolName,
        description: params.toolDescription ?? "Emit the structured response for this turn.",
        input_schema: inputSchema,
      }],
      tool_choice: { type: "tool", name: params.toolName },
    }),
  }).catch(costUnknown);

  // An HTTP error is not billed.
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new AnthropicTransportError(`Anthropic API error ${res.status} ${res.statusText}: ${detail.slice(0, 200)}`, res.status);
  }

  const data = (await res.json().catch(costUnknown)) as {
    content?: Array<{ type: string; name?: string; input?: unknown }>;
    usage?: AnthropicUsage;
  };
  await params.onUsage?.(params.model, data.usage ?? null);
  const toolUse = (data.content ?? []).find((b) => b.type === "tool_use" && b.name === params.toolName);
  if (!toolUse) {
    throw new MalformedToolCallError(`completeStructured: no tool_use block named "${params.toolName}" in response`);
  }
  const parsed = params.toolSchema.safeParse(toolUse.input);
  if (!parsed.success) {
    throw new MalformedToolCallError(`completeStructured: validation failed: ${parsed.error.message.slice(0, 200)}`);
  }
  return parsed.data;
}
