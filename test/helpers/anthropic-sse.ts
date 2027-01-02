// Shared test helpers for constructing Anthropic Messages API SSE responses.
import type { AnthropicUsage } from "../../src/spend/pricing";

const enc = new TextEncoder();

export function sseChunk(event: string, data: unknown): Uint8Array {
  return enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export interface SseToolResponseOptions {
  usage?: AnthropicUsage | null;
  chunkSize?: number;
  omitToolUse?: boolean;
}

/**
 * Build a 200 `text/event-stream` Response formatted like Anthropic's streaming
 * Messages API for a forced `tool_use` call (or a malformed reply with no tool
 * block when `omitToolUse` is true).
 */
export function anthropicSseToolResponse(
  toolName: string,
  input: unknown,
  opts: SseToolResponseOptions = {},
): Response {
  const json = JSON.stringify(input);
  const chunkSize = opts.chunkSize ?? Math.max(1, Math.ceil(json.length / 4));
  const usage = opts.usage;
  const startUsage =
    usage === undefined
      ? { input_tokens: 1000, output_tokens: 1 }
      : usage === null
        ? undefined
        : {
            input_tokens: usage.input_tokens,
            output_tokens: 1,
            ...(usage.cache_creation_input_tokens !== undefined
              ? { cache_creation_input_tokens: usage.cache_creation_input_tokens }
              : {}),
            ...(usage.cache_read_input_tokens !== undefined
              ? { cache_read_input_tokens: usage.cache_read_input_tokens }
              : {}),
          };
  const deltaUsage =
    usage === undefined
      ? { output_tokens: 200 }
      : usage === null
        ? undefined
        : { output_tokens: usage.output_tokens };

  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(
        sseChunk("message_start", {
          type: "message_start",
          message: {
            id: "msg_test",
            type: "message",
            role: "assistant",
            content: [],
            ...(startUsage ? { usage: startUsage } : {}),
          },
        }),
      );
      if (!opts.omitToolUse) {
        c.enqueue(
          sseChunk("content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "toolu_test", name: toolName, input: {} },
          }),
        );
        for (let i = 0; i < json.length; i += chunkSize) {
          c.enqueue(
            sseChunk("content_block_delta", {
              type: "content_block_delta",
              index: 0,
              delta: { type: "input_json_delta", partial_json: json.slice(i, i + chunkSize) },
            }),
          );
        }
        c.enqueue(sseChunk("content_block_stop", { type: "content_block_stop", index: 0 }));
      }
      c.enqueue(
        sseChunk("message_delta", {
          type: "message_delta",
          delta: { stop_reason: opts.omitToolUse ? "end_turn" : "tool_use", stop_sequence: null },
          ...(deltaUsage ? { usage: deltaUsage } : {}),
        }),
      );
      c.enqueue(sseChunk("message_stop", { type: "message_stop" }));
      c.close();
    },
  });

  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}
