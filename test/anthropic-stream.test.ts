import { describe, it, expect } from "vitest";
import {
  completeStructured,
  streamStructured,
  AnthropicTransportError,
  MalformedToolCallError,
  type StreamStructuredEvent,
} from "../src/llm/anthropic";
import * as toolcalls from "../src/llm/generated/toolcalls";
import { WizardOutput, WizardOutputInsertSchema, type WizardOutput as WizardOutputType } from "../src/db/generated/WizardOutput";
import { costMicroUsd, type AnthropicUsage } from "../src/spend/pricing";

const VALID_TAKE: WizardOutputType = {
  stance: "supports",
  takeMarkdown: "Streamed **words** with \"quotes\" & <em>escaped</em> — 🧙",
  oneLineSummary: "Streamed words.",
  confidence: 0.8,
  keyClaims: ["One", "Two"],
};

const encoder = new TextEncoder();
function sseFrame(event: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function buildAnthropicSseResponse(opts: {
  toolName?: string;
  json?: string;
  chunkSize?: number;
  startUsage?: Partial<AnthropicUsage>;
  deltaUsage?: Partial<AnthropicUsage>;
  omitMessageStop?: boolean;
  midStreamError?: { type: string; message: string };
  omitToolUse?: boolean;
}): Response {
  const toolName = opts.toolName ?? "emit_wizard_take";
  const json = opts.json ?? JSON.stringify(VALID_TAKE);
  const chunkSize = opts.chunkSize ?? 7;
  const startUsage = opts.startUsage ?? {
    input_tokens: 1200,
    output_tokens: 1,
    cache_creation_input_tokens: 100,
    cache_read_input_tokens: 50,
  };
  const deltaUsage = opts.deltaUsage ?? { output_tokens: 240 };

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        sseFrame("message_start", {
          type: "message_start",
          message: { id: "msg_1", type: "message", role: "assistant", content: [], usage: startUsage },
        }),
      );
      if (!opts.omitToolUse) {
        controller.enqueue(
          sseFrame("content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "toolu_1", name: toolName, input: {} },
          }),
        );
        for (let i = 0; i < json.length; i += chunkSize) {
          controller.enqueue(
            sseFrame("content_block_delta", {
              type: "content_block_delta",
              index: 0,
              delta: { type: "input_json_delta", partial_json: json.slice(i, i + chunkSize) },
            }),
          );
        }
        controller.enqueue(sseFrame("content_block_stop", { type: "content_block_stop", index: 0 }));
      }
      if (opts.midStreamError) {
        controller.enqueue(sseFrame("error", { type: "error", error: opts.midStreamError }));
        controller.close();
        return;
      }
      if (!opts.omitMessageStop) {
        controller.enqueue(
          sseFrame("message_delta", {
            type: "message_delta",
            delta: { stop_reason: "tool_use", stop_sequence: null },
            usage: deltaUsage,
          }),
        );
        controller.enqueue(sseFrame("message_stop", { type: "message_stop" }));
      }
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });
}

describe("streamStructured + streamEmitWizardTake", () => {
  it("only generates streamEmitWizardTake — no unused streamEmitVerdict", () => {
    expect(typeof toolcalls.streamEmitWizardTake).toBe("function");
    expect("streamEmitVerdict" in toolcalls).toBe(false);
  });

  it("streams incremental takeMarkdown deltas and matches completeStructured output & spend", async () => {
    const streamUsages: Array<AnthropicUsage | null> = [];
    const syncUsages: Array<AnthropicUsage | null> = [];
    const fullUsage: AnthropicUsage = {
      input_tokens: 1200,
      output_tokens: 240,
      cache_creation_input_tokens: 100,
      cache_read_input_tokens: 50,
    };

    let sentStreamFlag: unknown;
    const streamFetch: typeof fetch = async (_url, init) => {
      sentStreamFlag = (JSON.parse(String(init?.body ?? "{}")) as { stream?: unknown }).stream;
      return buildAnthropicSseResponse({
        chunkSize: 5,
        startUsage: {
          input_tokens: fullUsage.input_tokens,
          output_tokens: 1,
          cache_creation_input_tokens: fullUsage.cache_creation_input_tokens,
          cache_read_input_tokens: fullUsage.cache_read_input_tokens,
        },
        deltaUsage: { output_tokens: fullUsage.output_tokens },
      });
    };

    const syncFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          content: [{ type: "tool_use", name: "emit_wizard_take", input: VALID_TAKE }],
          usage: fullUsage,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const deltas: string[] = [];
    let streamedResult: WizardOutputType | null = null;
    for await (const ev of toolcalls.streamEmitWizardTake({
      apiKey: "k",
      system: "sys",
      messages: [{ role: "user", content: "q" }],
      streamField: WizardOutput.takeMarkdown.name,
      fetchImpl: streamFetch,
      onUsage: async (_m, u) => { streamUsages.push(u); },
    })) {
      if (ev.type === "delta") deltas.push(ev.delta);
      else streamedResult = ev.value;
    }

    const syncResult = await completeStructured({
      apiKey: "k",
      system: "sys",
      messages: [{ role: "user", content: "q" }],
      model: "claude-sonnet-4-6",
      maxTokens: 1024,
      toolName: "emit_wizard_take",
      toolSchema: WizardOutputInsertSchema,
      fetchImpl: syncFetch,
      onUsage: async (_m, u) => { syncUsages.push(u); },
    });

    expect(sentStreamFlag).toBe(true);
    expect(deltas.length).toBeGreaterThan(3);
    expect(deltas.join("")).toBe(VALID_TAKE.takeMarkdown);
    expect(streamedResult).toEqual(syncResult);
    expect(streamUsages).toEqual(syncUsages);
    expect(costMicroUsd("claude-sonnet-4-6", streamUsages[0]!)).toBe(
      costMicroUsd("claude-sonnet-4-6", syncUsages[0]!),
    );
  });

  it("treats Anthropic ping frames as signs of life for the idle timeout", async () => {
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(
          sseFrame("message_start", {
            type: "message_start",
            message: { usage: { input_tokens: 100, output_tokens: 1 } },
          }),
        );
        // Send pings every 30ms for 150ms — longer than chunkTimeoutMs (80ms)
        for (let i = 0; i < 4; i += 1) {
          await new Promise((r) => setTimeout(r, 30));
          controller.enqueue(sseFrame("ping", { type: "ping" }));
        }
        controller.enqueue(
          sseFrame("content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "toolu_1", name: "emit_wizard_take", input: {} },
          }),
        );
        controller.enqueue(
          sseFrame("content_block_delta", {
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(VALID_TAKE) },
          }),
        );
        controller.enqueue(sseFrame("content_block_stop", { type: "content_block_stop", index: 0 }));
        controller.enqueue(
          sseFrame("message_delta", {
            type: "message_delta",
            delta: { stop_reason: "tool_use" },
            usage: { output_tokens: 50 },
          }),
        );
        controller.enqueue(sseFrame("message_stop", { type: "message_stop" }));
        controller.close();
      },
    });
    const fetchImpl: typeof fetch = async () =>
      new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });

    const events: StreamStructuredEvent<WizardOutputType>[] = [];
    for await (const ev of toolcalls.streamEmitWizardTake({
      apiKey: "k",
      system: "s",
      messages: [{ role: "user", content: "q" }],
      streamField: WizardOutput.takeMarkdown.name,
      chunkTimeoutMs: 80,
      fetchImpl,
    })) {
      events.push(ev);
    }
    expect(events.some((e) => e.type === "result")).toBe(true);
  });

  it("aborts a stalled stream on idle timeout, books unknown usage once, and makes NO retry call", async () => {
    let calls = 0;
    const usages: Array<AnthropicUsage | null> = [];
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            sseFrame("message_start", {
              type: "message_start",
              message: { usage: { input_tokens: 100, output_tokens: 1 } },
            }),
          );
          controller.enqueue(
            sseFrame("content_block_start", {
              type: "content_block_start",
              index: 0,
              content_block: { type: "tool_use", id: "t1", name: "emit_wizard_take", input: {} },
            }),
          );
          controller.enqueue(
            sseFrame("content_block_delta", {
              type: "content_block_delta",
              index: 0,
              delta: { type: "input_json_delta", partial_json: '{"takeMarkdown":"stuck' },
            }),
          );
          // Never sends anything else or closes.
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    };

    const deltas: string[] = [];
    await expect(async () => {
      for await (const ev of toolcalls.streamEmitWizardTake({
        apiKey: "k",
        system: "s",
        messages: [{ role: "user", content: "q" }],
        streamField: WizardOutput.takeMarkdown.name,
        chunkTimeoutMs: 50,
        fetchImpl,
        onUsage: async (_m, u) => { usages.push(u); },
      })) {
        if (ev.type === "delta") deltas.push(ev.delta);
      }
    }).rejects.toThrow(AnthropicTransportError);

    expect(deltas.join("")).toBe("stuck");
    expect(calls).toBe(1);
    expect(usages).toEqual([null]);
  });

  it("does NOT retry on premature EOF or Anthropic mid-stream error, and books usage once", async () => {
    for (const mode of ["eof", "error"] as const) {
      let calls = 0;
      const usages: Array<AnthropicUsage | null> = [];
      const fetchImpl: typeof fetch = async () => {
        calls += 1;
        return mode === "eof"
          ? buildAnthropicSseResponse({ omitMessageStop: true })
          : buildAnthropicSseResponse({ midStreamError: { type: "overloaded_error", message: "Overloaded" } });
      };

      await expect(async () => {
        for await (const _ev of toolcalls.streamEmitWizardTake({
          apiKey: "k",
          system: "s",
          messages: [{ role: "user", content: "q" }],
          streamField: WizardOutput.takeMarkdown.name,
          fetchImpl,
          onUsage: async (_m, u) => { usages.push(u); },
        })) {
          // drain
        }
      }).rejects.toThrow(AnthropicTransportError);

      expect(calls, `mode=${mode}`).toBe(1);
      expect(usages, `mode=${mode}`).toEqual([null]);
    }
  });

  it("retries once non-streaming when attempt 1 streamed deltas then failed Zod validation (never splices attempt 2 deltas)", async () => {
    let calls = 0;
    const usages: Array<AnthropicUsage | null> = [];
    const invalidTake = { ...VALID_TAKE, takeMarkdown: "Draft from bad attempt", confidence: 99 };
    const fetchImpl: typeof fetch = async (_url, init) => {
      calls += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean };
      if (calls === 1) {
        expect(body.stream).toBe(true);
        return buildAnthropicSseResponse({ json: JSON.stringify(invalidTake), chunkSize: 8 });
      }
      expect(body.stream).toBeUndefined();
      return new Response(
        JSON.stringify({
          content: [{ type: "tool_use", name: "emit_wizard_take", input: VALID_TAKE }],
          usage: { input_tokens: 1300, output_tokens: 200 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const deltas: string[] = [];
    let result: WizardOutputType | null = null;
    for await (const ev of toolcalls.streamEmitWizardTake({
      apiKey: "k",
      system: "s",
      messages: [{ role: "user", content: "q" }],
      streamField: WizardOutput.takeMarkdown.name,
      fetchImpl,
      onUsage: async (_m, u) => { usages.push(u); },
    })) {
      if (ev.type === "delta") deltas.push(ev.delta);
      else result = ev.value;
    }

    expect(calls).toBe(2);
    expect(deltas.join("")).toBe("Draft from bad attempt");
    expect(result).toEqual(VALID_TAKE);
    expect(usages).toHaveLength(2);
    expect(usages[0]).toMatchObject({ input_tokens: 1200, output_tokens: 240 });
    expect(usages[1]).toMatchObject({ input_tokens: 1300, output_tokens: 200 });
  });

  it("throws MalformedToolCallError after two invalid attempts and reports usage for both", async () => {
    let calls = 0;
    const usages: Array<AnthropicUsage | null> = [];
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return buildAnthropicSseResponse({ omitToolUse: true });
    };

    await expect(async () => {
      for await (const _ev of toolcalls.streamEmitWizardTake({
        apiKey: "k",
        system: "s",
        messages: [{ role: "user", content: "q" }],
        streamField: WizardOutput.takeMarkdown.name,
        fetchImpl,
        onUsage: async (_m, u) => { usages.push(u); },
      })) {
        // drain
      }
    }).rejects.toThrow(MalformedToolCallError);

    expect(calls).toBe(2);
    expect(usages).toHaveLength(2);
  });

  it("reports usage once and cancels reader when consumer breaks out mid-stream", async () => {
    let cancelled = false;
    const usages: Array<AnthropicUsage | null> = [];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          sseFrame("message_start", {
            type: "message_start",
            message: { usage: { input_tokens: 500, output_tokens: 1 } },
          }),
        );
        controller.enqueue(
          sseFrame("content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "t1", name: "emit_wizard_take", input: {} },
          }),
        );
        controller.enqueue(
          sseFrame("content_block_delta", {
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: '{"takeMarkdown":"first piece' },
          }),
        );
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchImpl: typeof fetch = async () =>
      new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });

    for await (const ev of streamStructured({
      apiKey: "k",
      system: "s",
      messages: [{ role: "user", content: "q" }],
      model: "claude-sonnet-4-6",
      maxTokens: 1024,
      toolName: "emit_wizard_take",
      toolSchema: WizardOutputInsertSchema,
      streamField: WizardOutput.takeMarkdown.name,
      fetchImpl,
      onUsage: async (_m, u) => { usages.push(u); },
    })) {
      if (ev.type === "delta") break;
    }

    expect(cancelled).toBe(true);
    expect(usages).toEqual([null]);
  });
});
