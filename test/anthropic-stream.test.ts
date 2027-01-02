import { describe, it, expect, vi, afterEach } from "vitest";
import {
  completeStructured,
  streamStructured,
  AnthropicTransportError,
  MalformedToolCallError,
  type StreamStructuredEvent,
} from "../src/llm/anthropic";
import {
  ANTHROPIC_CALL_TIMEOUT_MS,
  ANTHROPIC_STREAM_IDLE_TIMEOUT_MS,
} from "../src/config/council-limits";

afterEach(() => vi.useRealTimers());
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
    let sentEagerFlag: unknown;
    let sentToolChoice: unknown;
    let sentOutputConfig: unknown;
    let syncEagerFlag: unknown;
    const streamFetch: typeof fetch = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        stream?: unknown;
        tool_choice?: unknown;
        output_config?: unknown;
        tools?: Array<{ eager_input_streaming?: unknown }>;
      };
      sentStreamFlag = parsed.stream;
      sentToolChoice = parsed.tool_choice;
      sentOutputConfig = parsed.output_config;
      sentEagerFlag = parsed.tools?.[0]?.eager_input_streaming;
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

    const syncFetch: typeof fetch = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        tools?: Array<{ eager_input_streaming?: unknown }>;
      };
      syncEagerFlag = parsed.tools?.[0]?.eager_input_streaming;
      return new Response(
        JSON.stringify({
          content: [{ type: "tool_use", name: "emit_wizard_take", input: VALID_TAKE }],
          usage: fullUsage,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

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
    expect(sentEagerFlag).toBe(true);
    expect(sentToolChoice).toEqual({ type: "auto" });
    expect(sentOutputConfig).toEqual({ effort: "low" });
    expect(syncEagerFlag).toBeUndefined();
    expect(deltas.length).toBeGreaterThan(3);
    expect(deltas.join("")).toBe(VALID_TAKE.takeMarkdown);
    expect(streamedResult).toEqual(syncResult);
    expect(streamUsages).toEqual(syncUsages);
    expect(costMicroUsd("claude-sonnet-5-6", streamUsages[0]!)).toBe(
      costMicroUsd("claude-sonnet-5-6", syncUsages[0]!),
    );
  });

  it("skips a leading thinking block in SSE before streaming the tool_use block", async () => {
    const json = JSON.stringify(VALID_TAKE);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          sseFrame("message_start", {
            type: "message_start",
            message: { id: "msg_t", type: "message", role: "assistant", content: [], usage: { input_tokens: 500, output_tokens: 1 } },
          }),
        );
        // Block 0: adaptive thinking block (must be ignored completely)
        controller.enqueue(
          sseFrame("content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: { type: "thinking", thinking: "" },
          }),
        );
        controller.enqueue(
          sseFrame("content_block_delta", {
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: '{"takeMarkdown":"DEC0Y"}' },
          }),
        );
        controller.enqueue(
          sseFrame("content_block_delta", {
            type: "content_block_delta",
            index: 0,
            delta: { type: "signature_delta", signature: "sig_abc" },
          }),
        );
        controller.enqueue(sseFrame("content_block_stop", { type: "content_block_stop", index: 0 }));
        // Block 1: actual tool_use block
        controller.enqueue(
          sseFrame("content_block_start", {
            type: "content_block_start",
            index: 1,
            content_block: { type: "tool_use", id: "toolu_1", name: "emit_wizard_take", input: {} },
          }),
        );
        for (let i = 0; i < json.length; i += 11) {
          controller.enqueue(
            sseFrame("content_block_delta", {
              type: "content_block_delta",
              index: 1,
              delta: { type: "input_json_delta", partial_json: json.slice(i, i + 11) },
            }),
          );
        }
        controller.enqueue(sseFrame("content_block_stop", { type: "content_block_stop", index: 1 }));
        controller.enqueue(
          sseFrame("message_delta", {
            type: "message_delta",
            delta: { stop_reason: "tool_use", stop_sequence: null },
            usage: { output_tokens: 180 },
          }),
        );
        controller.enqueue(sseFrame("message_stop", { type: "message_stop" }));
        controller.close();
      },
    });
    const fetchImpl: typeof fetch = async () =>
      new Response(body, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });

    const deltas: string[] = [];
    let result: WizardOutputType | null = null;
    for await (const ev of streamStructured({
      apiKey: "k",
      system: "s",
      messages: [{ role: "user", content: "q" }],
      model: "claude-sonnet-5-6",
      maxTokens: 2048,
      effort: "low",
      toolName: "emit_wizard_take",
      toolSchema: WizardOutputInsertSchema,
      streamField: WizardOutput.takeMarkdown.name,
      fetchImpl,
    })) {
      if (ev.type === "delta") deltas.push(ev.delta);
      else result = ev.value;
    }

    expect(deltas.join("")).toBe(VALID_TAKE.takeMarkdown);
    expect(result).toEqual(VALID_TAKE);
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

  it("aborts a streamed call that never answers after 60s silence, books unknown usage once, and does NOT retry", async () => {
    vi.useFakeTimers();
    let calls = 0;
    let aborted = false;
    const usages: Array<AnthropicUsage | null> = [];
    const fetchImpl = ((_url: unknown, init?: RequestInit) => {
      calls += 1;
      return new Promise<Response>(() => {
        init?.signal?.addEventListener("abort", () => { aborted = true; });
      });
    }) as unknown as typeof fetch;

    const run = (async () => {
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
    })();
    const rejection = expect(run).rejects.toThrow(AnthropicTransportError);
    await vi.advanceTimersByTimeAsync(ANTHROPIC_STREAM_IDLE_TIMEOUT_MS);
    await rejection;

    expect(aborted).toBe(true);
    expect(calls).toBe(1);
    expect(usages).toEqual([null]);
  });

  it("aborts a streamed call at the 3-minute whole-call limit even while pings keep arriving", async () => {
    vi.useFakeTimers();
    let calls = 0;
    let aborted = false;
    const usages: Array<AnthropicUsage | null> = [];
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      calls += 1;
      init?.signal?.addEventListener("abort", () => { aborted = true; });
      let iv: ReturnType<typeof setInterval> | undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            sseFrame("message_start", {
              type: "message_start",
              message: { usage: { input_tokens: 100, output_tokens: 1 } },
            }),
          );
          iv = setInterval(() => {
            try {
              controller.enqueue(sseFrame("ping", { type: "ping" }));
            } catch {
              clearInterval(iv);
            }
          }, 20_000);
        },
        cancel() {
          clearInterval(iv);
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;

    const run = (async () => {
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
    })();
    const rejection = expect(run).rejects.toThrow(AnthropicTransportError);
    // Advance past 3 minutes in 20s steps so pings keep resetting the 60s silence timer.
    for (let t = 0; t < ANTHROPIC_CALL_TIMEOUT_MS; t += 20_000) {
      await vi.advanceTimersByTimeAsync(20_000);
    }
    await rejection;

    expect(aborted).toBe(true);
    expect(calls).toBe(1);
    expect(usages).toEqual([null]);
  });

  it("aborts completeStructured (callEmitVerdict) at 3 minutes when the service never answers or stops mid-body, without retrying", async () => {
    for (const mode of ["never", "mid-body"] as const) {
      vi.useFakeTimers();
      let calls = 0;
      let aborted = false;
      const usages: Array<AnthropicUsage | null> = [];
      const fetchImpl = ((_url: unknown, init?: RequestInit) => {
        calls += 1;
        init?.signal?.addEventListener("abort", () => { aborted = true; });
        if (mode === "never") return new Promise<Response>(() => {});
        const hangingBody = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(encoder.encode('{"content":['));
            // Stops mid-JSON forever.
          },
        });
        return Promise.resolve(
          new Response(hangingBody, { status: 200, headers: { "content-type": "application/json" } }),
        );
      }) as unknown as typeof fetch;

      const run = toolcalls.callEmitVerdict({
        apiKey: "k",
        system: "s",
        messages: [{ role: "user", content: "q" }],
        fetchImpl,
        onUsage: async (_m, u) => { usages.push(u); },
      });
      const rejection = expect(run).rejects.toThrow(AnthropicTransportError);
      await vi.advanceTimersByTimeAsync(ANTHROPIC_CALL_TIMEOUT_MS);
      await rejection;

      expect(aborted, `mode=${mode}`).toBe(true);
      expect(calls, `mode=${mode}`).toBe(1);
      expect(usages, `mode=${mode}`).toEqual([null]);
      vi.useRealTimers();
    }
  });

  it("treats cut-off / invalid JSON under eager_input_streaming as MalformedToolCallError and retries once", async () => {
    let calls = 0;
    const usages: Array<AnthropicUsage | null> = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      calls += 1;
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        stream?: boolean;
        tools?: Array<{ eager_input_streaming?: boolean }>;
      };
      if (calls === 1) {
        expect(req.stream).toBe(true);
        expect(req.tools?.[0]?.eager_input_streaming).toBe(true);
        // Simulate max_tokens cutting off unvalidated JSON mid-string under eager_input_streaming.
        return buildAnthropicSseResponse({
          json: '{"stance":"supports","takeMarkdown":"Cut off mid-sent',
          chunkSize: 10,
          startUsage: { input_tokens: 1100, output_tokens: 1 },
          deltaUsage: { output_tokens: 1024 },
        });
      }
      // Retry runs non-streaming without eager_input_streaming and succeeds cleanly.
      expect(req.stream).toBeUndefined();
      expect(req.tools?.[0]?.eager_input_streaming).toBeUndefined();
      return new Response(
        JSON.stringify({
          content: [{ type: "tool_use", name: "emit_wizard_take", input: VALID_TAKE }],
          usage: { input_tokens: 1200, output_tokens: 210 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const deltas: string[] = [];
    let finalTake: WizardOutputType | null = null;
    for await (const ev of toolcalls.streamEmitWizardTake({
      apiKey: "k",
      system: "s",
      messages: [{ role: "user", content: "q" }],
      streamField: WizardOutput.takeMarkdown.name,
      fetchImpl,
      onUsage: async (_m, u) => { usages.push(u); },
    })) {
      if (ev.type === "delta") deltas.push(ev.delta);
      else finalTake = ev.value;
    }

    expect(calls).toBe(2);
    expect(deltas.join("")).toBe("Cut off mid-sent");
    expect(finalTake).toEqual(VALID_TAKE);
    expect(usages).toHaveLength(2);
    expect(usages[0]).toMatchObject({ input_tokens: 1100, output_tokens: 1024 });
    expect(usages[1]).toMatchObject({ input_tokens: 1200, output_tokens: 210 });
  });

  it("bounds stalled HTTP error response bodies with remaining deadline in both completeStructured and streamStructured, preserving status and staying unbilled", async () => {
    for (const mode of ["complete", "stream"] as const) {
      vi.useFakeTimers();
      let aborted = false;
      const usages: Array<AnthropicUsage | null> = [];
      const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
        init?.signal?.addEventListener("abort", () => { aborted = true; });
        const hangingErrorBody = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(encoder.encode("overloaded..."));
            // Never closes error body.
          },
        });
        return new Response(hangingErrorBody, { status: 529, statusText: "Overloaded" });
      }) as unknown as typeof fetch;

      const run =
        mode === "complete"
          ? toolcalls.callEmitVerdict({
              apiKey: "k",
              system: "s",
              messages: [{ role: "user", content: "q" }],
              fetchImpl,
              onUsage: async (_m, u) => { usages.push(u); },
            })
          : (async () => {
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
            })();

      let caught: unknown;
      const handled = run.catch((e) => { caught = e; });
      await vi.advanceTimersByTimeAsync(ANTHROPIC_CALL_TIMEOUT_MS);
      await handled;

      expect(caught, `mode=${mode}`).toBeInstanceOf(AnthropicTransportError);
      expect((caught as AnthropicTransportError).status, `mode=${mode}`).toBe(529);
      expect(aborted, `mode=${mode}`).toBe(true);
      // HTTP errors stay unbilled.
      expect(usages, `mode=${mode}`).toEqual([]);
      vi.useRealTimers();
    }
  });

  it("rejects a non-text/event-stream response in streamStructured as AnthropicTransportError without retrying", async () => {
    let calls = 0;
    const usages: Array<AnthropicUsage | null> = [];
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response(JSON.stringify({ content: [{ type: "tool_use", name: "emit_wizard_take", input: VALID_TAKE }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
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

    expect(calls).toBe(1);
    expect(usages).toEqual([null]);
  });

  it("aborts completeStructured and streamStructured immediately when external signal fires, books unknown usage once, and does NOT retry", async () => {
    for (const mode of ["complete-fetch", "complete-body", "stream-fetch", "stream-body"] as const) {
      let calls = 0;
      let fetchAborted = false;
      let streamCancelled = false;
      const usages: Array<AnthropicUsage | null> = [];
      const external = new AbortController();

      const fetchImpl = ((_url: unknown, init?: RequestInit) => {
        calls += 1;
        init?.signal?.addEventListener("abort", () => { fetchAborted = true; });
        if (mode === "complete-fetch" || mode === "stream-fetch") {
          queueMicrotask(() => external.abort());
          return new Promise<Response>(() => {});
        }
        if (mode === "complete-body") {
          const hanging = new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(encoder.encode('{"content":['));
            },
            pull() {
              external.abort();
            },
            cancel() { streamCancelled = true; },
          });
          return Promise.resolve(new Response(hanging, { status: 200, headers: { "content-type": "application/json" } }));
        }
        const hangingSse = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(sseFrame("message_start", { type: "message_start", message: { usage: { input_tokens: 100, output_tokens: 1 } } }));
          },
          pull() {
            external.abort();
          },
          cancel() { streamCancelled = true; },
        });
        return Promise.resolve(new Response(hangingSse, { status: 200, headers: { "content-type": "text/event-stream" } }));
      }) as unknown as typeof fetch;

      const run =
        mode.startsWith("complete")
          ? toolcalls.callEmitVerdict({
              apiKey: "k",
              system: "s",
              messages: [{ role: "user", content: "q" }],
              signal: external.signal,
              fetchImpl,
              onUsage: async (_m, u) => { usages.push(u); },
            })
          : (async () => {
              for await (const _ev of toolcalls.streamEmitWizardTake({
                apiKey: "k",
                system: "s",
                messages: [{ role: "user", content: "q" }],
                streamField: WizardOutput.takeMarkdown.name,
                signal: external.signal,
                fetchImpl,
                onUsage: async (_m, u) => { usages.push(u); },
              })) {
                // drain
              }
            })();

      await expect(run, `mode=${mode}`).rejects.toThrow(AnthropicTransportError);
      expect(calls, `mode=${mode}`).toBe(1);
      expect(fetchAborted, `mode=${mode}`).toBe(true);
      if (mode === "stream-body") expect(streamCancelled, `mode=${mode}`).toBe(true);
      expect(usages, `mode=${mode}`).toEqual([null]);
    }
  });

  it("does not call fetch or bill usage when external signal is already aborted before the call starts", async () => {
    const external = new AbortController();
    external.abort();
    let calls = 0;
    const usages: Array<AnthropicUsage | null> = [];
    const fetchImpl = (async () => {
      calls += 1;
      return new Response("never", { status: 200 });
    }) as unknown as typeof fetch;

    await expect(
      toolcalls.callEmitVerdict({
        apiKey: "k",
        system: "s",
        messages: [{ role: "user", content: "q" }],
        signal: external.signal,
        fetchImpl,
        onUsage: async (_m, u) => { usages.push(u); },
      }),
    ).rejects.toThrow(AnthropicTransportError);

    await expect(async () => {
      for await (const _ev of toolcalls.streamEmitWizardTake({
        apiKey: "k",
        system: "s",
        messages: [{ role: "user", content: "q" }],
        streamField: WizardOutput.takeMarkdown.name,
        signal: external.signal,
        fetchImpl,
        onUsage: async (_m, u) => { usages.push(u); },
      })) {
        // drain
      }
    }).rejects.toThrow(AnthropicTransportError);

    expect(calls).toBe(0);
    expect(usages).toEqual([]);
  });
});
