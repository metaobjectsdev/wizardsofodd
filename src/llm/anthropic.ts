import { defaultTimers, timerElapsed, timerNow } from "@metaobjectsdev/runtime-ts/timers";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { ANTHROPIC_CALL_TIMEOUT_MS, ANTHROPIC_STREAM_IDLE_TIMEOUT_MS } from "../config/council-limits";
import type { AnthropicUsage } from "../spend/pricing";
import { JsonStringFieldExtractor } from "./json-string-field-stream";

const DEFAULT_ANTHROPIC_TIMER_NAME = "anthropic::AnthropicApi";

async function* timedStream<T>(
  name: string, firstOp: string, totalOp: string,
  source: () => AsyncGenerator<T>, isFirst: (ev: T) => boolean, isDone: (ev: T) => boolean,
): AsyncGenerator<T> {
  const start = timerNow();
  let firstAt: number | undefined;
  let completed = false;
  try {
    for await (const ev of source()) {
      if (firstAt === undefined && isFirst(ev)) firstAt = timerElapsed(start);
      if (isDone(ev)) completed = true;
      yield ev;
    }
  } finally {
    const total = timerElapsed(start);
    if (completed) defaultTimers.record(name, firstOp, firstAt ?? total, false);
    defaultTimers.record(name, totalOp, total, !completed);
  }
}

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
 * server error) or a broken/stalled stream. A "your last response wasn't a valid
 * tool call" reminder can't fix this, so callers must NOT retry it as if the
 * model misbehaved and must NEVER fabricate a structured result (e.g. a canned
 * verdict) from it.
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

/** Anthropic Messages API `output_config.effort` levels. */
export type AnthropicEffort = "low" | "medium" | "high" | "xhigh" | "max";

const API_URL = "https://api.anthropic.com/v1/messages";

export interface CompleteStructuredParams<T> {
  apiKey: string;
  system: string | SystemBlock[];
  messages: AnthropicMessage[];
  /** Model id. No default here: the generated toolcall wrappers pass the toolcall's @model. */
  model: string;
  /** max_tokens. No default here: the generated toolcall wrappers pass the toolcall's @maxTokens. */
  maxTokens: number;
  /** Optional `output_config.effort` level from the toolcall's @effort. */
  effort?: AnthropicEffort;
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
  /** Whole-call time limit in ms; defaults to ANTHROPIC_CALL_TIMEOUT_MS (3 minutes). */
  timeoutMs?: number;
  /** Optional external abort signal (e.g. detached-council deadline) that stops the call early. */
  signal?: AbortSignal;
  /** Fixed full model name for call timers (e.g. `wizardsofodd::emitVerdict`); defaults to `anthropic::AnthropicApi`. */
  timerName?: string;
}

export type StreamStructuredEvent<T> =
  | { type: "delta"; delta: string }
  | { type: "result"; value: T };

export interface StreamStructuredParams<T> extends CompleteStructuredParams<T> {
  /** Top-level string field of the tool payload to stream incrementally as pieces arrive. */
  streamField: Extract<keyof T, string>;
  /**
   * Maximum milliseconds to wait between incoming SSE chunks/events (including
   * Anthropic `ping` events) before aborting as a transport error. Defaults to
   * ANTHROPIC_STREAM_IDLE_TIMEOUT_MS (60s).
   */
  chunkTimeoutMs?: number;
}

function buildRequestBody<T>(params: CompleteStructuredParams<T>, stream: boolean): string {
  const inputSchema = zodToJsonSchema(params.toolSchema, { target: "jsonSchema7" });
  return JSON.stringify({
    model: params.model,
    max_tokens: params.maxTokens,
    system: params.system,
    messages: params.messages,
    tools: [{
      name: params.toolName,
      description: params.toolDescription ?? "Emit the structured response for this turn.",
      input_schema: inputSchema,
      // Fine-grained tool streaming delivers input_json_delta fragments as Claude
      // writes them instead of buffering each parameter server-side until complete.
      // Only set on streamed requests; accumulated JSON is still parsed & Zod-checked.
      ...(stream ? { eager_input_streaming: true } : {}),
    }],
    // Claude 5.6 models reject forced tool_choice ("tool"/"any"); "auto" works
    // on all models, and a reply without the tool call falls into the malformed retry.
    tool_choice: { type: "auto" },
    ...(params.effort !== undefined ? { output_config: { effort: params.effort } } : {}),
    ...(stream ? { stream: true } : {}),
  });
}

function validateJsonToolResponse<T>(
  data: { content?: Array<{ type: string; name?: string; input?: unknown }> },
  params: CompleteStructuredParams<T>,
  caller: string,
): T {
  const toolUse = (data.content ?? []).find((b) => b.type === "tool_use" && b.name === params.toolName);
  if (!toolUse) {
    throw new MalformedToolCallError(`${caller}: no tool_use block named "${params.toolName}" in response`);
  }
  const parsed = params.toolSchema.safeParse(toolUse.input);
  if (!parsed.success) {
    throw new MalformedToolCallError(`${caller}: validation failed: ${parsed.error.message.slice(0, 200)}`);
  }
  return parsed.data;
}

/**
 * Read an HTTP error response body within the call's remaining deadline so a
 * stalled 429/5xx body can never hang the request. Returns "" on expiry/error
 * while keeping HTTP errors unbilled.
 */
async function readErrorDetail(
  res: Response,
  deadlineAt: number,
  ac: AbortController,
  signal?: AbortSignal,
): Promise<string> {
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0 || signal?.aborted) {
    ac.abort();
    void res.body?.cancel().catch(() => {});
    return "";
  }
  try {
    return await withTimeout(
      res.text(),
      remainingMs,
      () => {
        ac.abort();
        void res.body?.cancel().catch(() => {});
      },
      "Anthropic error body timed out",
      signal,
    );
  } catch {
    return "";
  }
}

export async function completeStructured<T>(params: CompleteStructuredParams<T>): Promise<T> {
  const timerName = params.timerName ?? DEFAULT_ANTHROPIC_TIMER_NAME;
  const start = timerNow();
  let failed = true;
  try {
    const result = await completeStructuredCore(params);
    failed = false;
    return result;
  } finally {
    defaultTimers.record(timerName, "complete", timerElapsed(start), failed);
  }
}

async function completeStructuredCore<T>(params: CompleteStructuredParams<T>): Promise<T> {
  if (params.signal?.aborted) {
    throw new AnthropicTransportError("Anthropic call aborted before request", 504);
  }
  const doFetch = params.fetchImpl ?? fetch;
  const totalTimeoutMs = params.timeoutMs ?? ANTHROPIC_CALL_TIMEOUT_MS;
  const deadlineAt = Date.now() + totalTimeoutMs;
  const ac = new AbortController();
  // Once the request is on its way it may be billed, whatever comes back.
  const costUnknown = async (err: unknown): Promise<never> => {
    await params.onUsage?.(params.model, null);
    throw err;
  };
  const res = await withTimeout(
    doFetch(API_URL, {
      method: "POST",
      headers: {
        "x-api-key": params.apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: buildRequestBody(params, false),
      signal: ac.signal,
    }),
    totalTimeoutMs,
    () => ac.abort(),
    `Anthropic request timed out after ${totalTimeoutMs}ms`,
    params.signal,
  ).catch(costUnknown);

  // An HTTP error is not billed.
  if (!res.ok) {
    const detail = await readErrorDetail(res, deadlineAt, ac, params.signal);
    throw new AnthropicTransportError(`Anthropic API error ${res.status} ${res.statusText}: ${detail.slice(0, 200)}`, res.status);
  }

  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0 || params.signal?.aborted) {
    ac.abort();
    void res.body?.cancel().catch(() => {});
    await params.onUsage?.(params.model, null);
    throw new AnthropicTransportError(
      params.signal?.aborted
        ? "Anthropic call aborted"
        : `Anthropic response timed out after ${totalTimeoutMs}ms`,
      504,
    );
  }
  const data = (await withTimeout(
    res.json(),
    remainingMs,
    () => {
      ac.abort();
      void res.body?.cancel().catch(() => {});
    },
    `Anthropic response timed out after ${totalTimeoutMs}ms`,
    params.signal,
  ).catch(costUnknown)) as {
    content?: Array<{ type: string; name?: string; input?: unknown }>;
    usage?: AnthropicUsage;
  };
  await params.onUsage?.(params.model, data.usage ?? null);
  return validateJsonToolResponse(data, params, "completeStructured");
}

interface PartialAnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

interface AnthropicSseEvent {
  type?: string;
  index?: number;
  message?: { usage?: PartialAnthropicUsage };
  content_block?: { type?: string; name?: string; input?: unknown };
  delta?: { type?: string; partial_json?: string; stop_reason?: string | null };
  usage?: PartialAnthropicUsage;
  error?: { type?: string; message?: string };
}

function mergeStreamUsage(
  start: PartialAnthropicUsage | null,
  delta: PartialAnthropicUsage | null,
): AnthropicUsage | null {
  if (!start || !delta) return null;
  const input = delta.input_tokens ?? start.input_tokens;
  const output = delta.output_tokens ?? start.output_tokens;
  if (typeof input !== "number" || typeof output !== "number") return null;
  const cacheCreate = delta.cache_creation_input_tokens ?? start.cache_creation_input_tokens;
  const cacheRead = delta.cache_read_input_tokens ?? start.cache_read_input_tokens;
  return {
    input_tokens: input,
    output_tokens: output,
    ...(cacheCreate !== undefined ? { cache_creation_input_tokens: cacheCreate } : {}),
    ...(cacheRead !== undefined ? { cache_read_input_tokens: cacheRead } : {}),
  };
}

function parseAnthropicSseBlock(block: string): AnthropicSseEvent | null {
  const lines = block.split("\n");
  const dataLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (dataLines.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(dataLines.join("\n"));
    if (typeof parsed === "object" && parsed !== null) return parsed as AnthropicSseEvent;
  } catch {
    return null;
  }
  return null;
}

function withTimeout<R>(
  promise: Promise<R>,
  timeoutMs: number,
  onTimeout: () => void,
  message: string,
  signal?: AbortSignal,
): Promise<R> {
  if (signal?.aborted) {
    onTimeout();
    void promise.catch(() => {});
    return Promise.reject(new AnthropicTransportError("Anthropic call aborted", 504));
  }
  return new Promise<R>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      onTimeout();
      reject(new AnthropicTransportError("Anthropic call aborted", 504));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      onTimeout();
      reject(new AnthropicTransportError(message, 504));
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

/**
 * Stream a tool_use response from Anthropic's Messages API (`stream: true`).
 * Skips any non-tool blocks (such as leading `thinking` blocks) until the named
 * `tool_use` block arrives, yields `{ type: "delta", delta }` pieces as
 * `params.streamField` grows, then validates the completed tool input with
 * `params.toolSchema` and yields `{ type: "result", value }`.
 *
 * Usage accounting: `onUsage` is called at most once per billed attempt — with
 * merged real tokens when `message_start` + `message_delta` usage arrived, or
 * `null` (worst-case reserve) if the stream broke or was aborted beforehand.
 * HTTP errors (!res.ok) are not billed. Stream/network failures throw
 * `AnthropicTransportError` (never `MalformedToolCallError`), so callers do not
 * retry a broken stream.
 */
export function streamStructured<T>(
  params: StreamStructuredParams<T>,
): AsyncGenerator<StreamStructuredEvent<T>> {
  return timedStream(
    params.timerName ?? DEFAULT_ANTHROPIC_TIMER_NAME,
    "firstWord",
    "complete",
    () => streamStructuredCore(params),
    (ev) => ev.type === "delta" && ev.delta.length > 0,
    (ev) => ev.type === "result",
  );
}

async function* streamStructuredCore<T>(
  params: StreamStructuredParams<T>,
): AsyncGenerator<StreamStructuredEvent<T>> {
  if (params.signal?.aborted) {
    throw new AnthropicTransportError("Anthropic call aborted before request", 504);
  }
  const doFetch = params.fetchImpl ?? fetch;
  const idleTimeoutMs = params.chunkTimeoutMs ?? ANTHROPIC_STREAM_IDLE_TIMEOUT_MS;
  const totalTimeoutMs = params.timeoutMs ?? ANTHROPIC_CALL_TIMEOUT_MS;
  const deadlineAt = Date.now() + totalTimeoutMs;
  const ac = new AbortController();

  const nextWaitWindow = (): { ms: number; message: string } => {
    if (params.signal?.aborted) {
      ac.abort();
      throw new AnthropicTransportError("Anthropic call aborted", 504);
    }
    const remainingTotalMs = deadlineAt - Date.now();
    if (remainingTotalMs <= 0) {
      ac.abort();
      throw new AnthropicTransportError(`Anthropic call exceeded ${totalTimeoutMs}ms limit`, 504);
    }
    if (remainingTotalMs <= idleTimeoutMs) {
      return { ms: remainingTotalMs, message: `Anthropic call exceeded ${totalTimeoutMs}ms limit` };
    }
    return { ms: idleTimeoutMs, message: `Anthropic stream stalled for ${idleTimeoutMs}ms` };
  };

  let usageReported = false;
  const reportUsage = async (usage: AnthropicUsage | null): Promise<void> => {
    if (usageReported) return;
    usageReported = true;
    await params.onUsage?.(params.model, usage);
  };

  let res: Response;
  try {
    const initialWait = nextWaitWindow();
    res = await withTimeout(
      doFetch(API_URL, {
        method: "POST",
        headers: {
          "x-api-key": params.apiKey,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: buildRequestBody(params, true),
        signal: ac.signal,
      }),
      initialWait.ms,
      () => ac.abort(),
      initialWait.message,
      params.signal,
    );
  } catch (err) {
    await reportUsage(null);
    if (err instanceof AnthropicTransportError) throw err;
    throw new AnthropicTransportError(
      `Anthropic fetch failed: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`,
      502,
    );
  }

  // An HTTP error is not billed.
  if (!res.ok) {
    const detail = await readErrorDetail(res, deadlineAt, ac, params.signal);
    throw new AnthropicTransportError(`Anthropic API error ${res.status} ${res.statusText}: ${detail.slice(0, 200)}`, res.status);
  }

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("text/event-stream") || !res.body) {
    void res.body?.cancel().catch(() => {});
    await reportUsage(null);
    throw new AnthropicTransportError(
      !res.body
        ? "Anthropic stream response had no body"
        : `Anthropic stream response had unexpected content-type "${contentType}"`,
      502,
    );
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const extractor = new JsonStringFieldExtractor(params.streamField);
  let readerDone = false;
  let buffer = "";
  let startUsage: PartialAnthropicUsage | null = null;
  let deltaUsage: PartialAnthropicUsage | null = null;
  let toolBlockIndex: number | null = null;
  let sawToolUse = false;
  let initialToolInput: unknown = undefined;
  let accumulatedJson = "";
  let sawMessageStop = false;

  const processBlock = (block: string): string => {
    const ev = parseAnthropicSseBlock(block);
    if (!ev) return "";
    switch (ev.type) {
      case "ping":
        // Explicit sign of life: the read that delivered this ping already
        // reset the idle timeout for the next read.
        return "";
      case "error": {
        const msg = ev.error?.message ?? ev.error?.type ?? "unknown stream error";
        throw new AnthropicTransportError(`Anthropic stream error: ${msg.slice(0, 200)}`, 502);
      }
      case "message_start":
        if (ev.message?.usage) startUsage = ev.message.usage;
        return "";
      case "content_block_start":
        if (ev.content_block?.type === "tool_use" && ev.content_block.name === params.toolName) {
          toolBlockIndex = ev.index ?? 0;
          sawToolUse = true;
          initialToolInput = ev.content_block.input;
        }
        return "";
      case "content_block_delta":
        if (
          toolBlockIndex !== null &&
          ev.index === toolBlockIndex &&
          ev.delta?.type === "input_json_delta" &&
          typeof ev.delta.partial_json === "string"
        ) {
          accumulatedJson += ev.delta.partial_json;
          return extractor.push(ev.delta.partial_json);
        }
        return "";
      case "message_delta":
        if (ev.usage) deltaUsage = ev.usage;
        return "";
      case "message_stop":
        sawMessageStop = true;
        return "";
      default:
        return "";
    }
  };

  try {
    while (true) {
      let readResult: ReadableStreamReadResult<Uint8Array>;
      try {
        const readWait = nextWaitWindow();
        readResult = await withTimeout(
          reader.read(),
          readWait.ms,
          () => {
            ac.abort();
            void reader.cancel(new Error(readWait.message)).catch(() => {});
          },
          readWait.message,
          params.signal,
        );
      } catch (err) {
        if (err instanceof AnthropicTransportError) throw err;
        throw new AnthropicTransportError(
          `Anthropic stream read failed: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`,
          502,
        );
      }

      if (readResult.done) {
        readerDone = true;
        break;
      }

      buffer = (buffer + decoder.decode(readResult.value, { stream: true })).replace(/\r\n/g, "\n");
      let sep: number;
      while ((sep = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const textDelta = processBlock(block);
        if (textDelta.length > 0) {
          yield { type: "delta", delta: textDelta };
        }
      }
    }

    // Flush trailing UTF-8 bytes and any final SSE block without trailing \n\n.
    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      const textDelta = processBlock(buffer);
      if (textDelta.length > 0) {
        yield { type: "delta", delta: textDelta };
      }
    }

    if (!sawMessageStop) {
      throw new AnthropicTransportError("Anthropic stream ended before message_stop", 502);
    }

    await reportUsage(mergeStreamUsage(startUsage, deltaUsage));

    if (!sawToolUse) {
      throw new MalformedToolCallError(`streamStructured: no tool_use block named "${params.toolName}" in response`);
    }

    let rawInput: unknown;
    if (accumulatedJson.trim().length > 0) {
      try {
        rawInput = JSON.parse(accumulatedJson);
      } catch (err) {
        throw new MalformedToolCallError(
          `streamStructured: invalid tool JSON: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`,
        );
      }
    } else {
      rawInput = initialToolInput ?? {};
    }

    const parsed = params.toolSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new MalformedToolCallError(`streamStructured: validation failed: ${parsed.error.message.slice(0, 200)}`);
    }
    yield { type: "result", value: parsed.data };
  } finally {
    if (!readerDone) {
      await reader.cancel().catch(() => {});
    }
    // Guarantee every billed stream reports usage once, even if aborted or broken mid-flight.
    if (!usageReported) {
      await reportUsage(mergeStreamUsage(startUsage, deltaUsage));
    }
  }
}
