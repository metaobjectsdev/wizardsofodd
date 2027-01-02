import { SELF, env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, it, expect, afterEach, vi } from "vitest";
import { z } from "zod";
import worker, { type Env } from "../src/index";
import { completeStructured, streamStructured, AnthropicTransportError } from "../src/llm/anthropic";
import { search } from "../src/llm/web-search";
import { verifyTurnstile } from "../src/middleware/turnstile";
import { anthropicSseToolResponse, sseChunk } from "./helpers/anthropic-sse";

interface TimerRow {
  name: string;
  kind: string;
  calls: number;
  failed: number;
  totalMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

interface TimersEnvelope {
  startedAt: string;
  copyId: string;
  rows: TimerRow[];
}

const TEST_TIMERS_KEY = "test-timers-secret-key-01";
const TEST_SEARCH_URL = "https://search.example.test";
const TEST_TURNSTILE_SECRET = "test-real-turnstile-secret";

let ipCounter = 10;
const freshIp = () => `203.0.113.${++ipCounter}`;

afterEach(() => {
  vi.restoreAllMocks();
});

function workerEnv(overrides: Partial<Env> = {}): Env {
  return {
    ...(env as Env),
    ...overrides,
  };
}

async function fetchWorker(path: string, envOverrides: Partial<Env> = {}, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://wizardsofodd.com${path}`, init), workerEnv(envOverrides), ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function readTimersJson(key = TEST_TIMERS_KEY): Promise<Map<string, TimerRow>> {
  const res = await fetchWorker(
    "/timers?top=500",
    { TIMERS_KEY: key },
    { headers: { Authorization: `Bearer ${key}`, Accept: "application/json" } },
  );
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const rows = (await res.json()) as TimerRow[];
  return new Map(rows.map((r) => [`${r.name}\0${r.kind}`, r]));
}

function rowDelta(before: Map<string, TimerRow>, after: Map<string, TimerRow>, name: string, kind: string) {
  const key = `${name}\0${kind}`;
  const b = before.get(key);
  const a = after.get(key);
  return {
    calls: (a?.calls ?? 0) - (b?.calls ?? 0),
    failed: (a?.failed ?? 0) - (b?.failed ?? 0),
  };
}

async function readStreamText(res: Response): Promise<string> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value);
  }
  return out;
}

describe("Call timers routes and key guard", () => {
  it("hides both /timers and /timers/page as 404 identical to an unknown path when TIMERS_KEY is unset or empty", async () => {
    const unknown = await fetchWorker("/does-not-exist-timers-probe");
    const unknownBody = await unknown.text();
    expect(unknown.status).toBe(404);

    for (const envOverrides of [{ TIMERS_KEY: undefined }, { TIMERS_KEY: "" }]) {
      for (const path of ["/timers", "/timers/page"]) {
        const res = await fetchWorker(path, envOverrides);
        expect(res.status).toBe(unknown.status);
        expect(res.headers.get("content-type")).toBe(unknown.headers.get("content-type"));
        expect(await res.text()).toBe(unknownBody);
      }
    }

    // Default test Worker env sets no TIMERS_KEY anywhere.
    for (const path of ["/timers", "/timers/page"]) {
      const res = await SELF.fetch(`https://wizardsofodd.com${path}`);
      expect(res.status).toBe(404);
      expect(await res.text()).toBe(unknownBody);
    }
  });

  it("refuses /timers without a key and with a wrong key exactly like an unknown address", async () => {
    const unknown = await fetchWorker("/does-not-exist-timers-probe", { TIMERS_KEY: TEST_TIMERS_KEY });
    const unknownBody = await unknown.text();
    expect(unknown.status).toBe(404);

    for (const headers of [
      undefined,
      { Authorization: "Bearer wrong-key" },
      { Authorization: `Basic ${btoa(TEST_TIMERS_KEY)}` },
    ]) {
      const res = await fetchWorker("/timers", { TIMERS_KEY: TEST_TIMERS_KEY }, headers ? { headers } : undefined);
      expect(res.status).toBe(unknown.status);
      expect(res.headers.get("content-type")).toBe(unknown.headers.get("content-type"));
      expect(await res.text()).toBe(unknownBody);
    }
  });

  it("serves the shipped /timers/page with its own strict SHA-256 CSP and zero data before unlock", async () => {
    const res = await fetchWorker("/timers/page", { TIMERS_KEY: TEST_TIMERS_KEY });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toMatch(/script-src 'sha256-[^']+'/);
    expect(csp).toMatch(/style-src 'sha256-[^']+'/);
    expect(csp).toContain("connect-src 'self'");

    const html = await res.text();
    expect(html).toContain('id="gate-form"');
    expect(html).not.toContain(TEST_TIMERS_KEY);
    expect(html).not.toContain("wizardsofodd::");

    // Passing a wrong Authorization header to /timers/page still leaks no timings data.
    const wrongHeaderPage = await fetchWorker("/timers/page", { TIMERS_KEY: TEST_TIMERS_KEY }, {
      headers: { Authorization: "Bearer wrong-key" },
    });
    expect(wrongHeaderPage.status).toBe(200);
    expect(await wrongHeaderPage.text()).toBe(html);

    // Other pages keep their own headers without being altered or weakened.
    const home = await env.ASSETS.fetch("https://wizardsofodd.com/");
    expect(home.status).toBe(200);
    expect(home.headers.get("content-security-policy")).toBeNull();
  });
});

describe("End-to-end council call timers", () => {
  it("records every outside call once (wizard firstWord + complete, verdict, search, Turnstile, D1, KV) without resetting on read", async () => {
    const secretQuestion = "UniqueQuestionSentinel-987654";
    const clientIp = freshIp();
    const before = await readTimersJson();

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
      if (url === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.startsWith(`${TEST_SEARCH_URL}/search`)) {
        return new Response(
          JSON.stringify({
            results: [{ title: "Example Source", url: "https://example.org/fact", content: "A verified fact." }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.startsWith("https://api.anthropic.com/")) {
        const body = JSON.parse((init?.body as string) ?? "{}");
        const toolName: string | undefined = body?.tools?.[0]?.name;
        if (toolName === "emit_wizard_take") {
          const payload = {
            stance: "supports",
            takeMarkdown: "A crisp streamed take.",
            oneLineSummary: "Crisp take.",
            confidence: 0.75,
            keyClaims: ["Point one"],
          };
          return anthropicSseToolResponse(toolName, payload, { usage: { input_tokens: 800, output_tokens: 120 } });
        }
        const verdict = {
          stance: "yes",
          confidence: 0.8,
          takeMarkdown: "The Guild agrees.",
          dissents: [],
          evidenceQuality: "mixed",
        };
        return new Response(
          JSON.stringify({
            content: [{ type: "tool_use", name: "emit_verdict", input: verdict }],
            usage: { input_tokens: 1200, output_tokens: 200 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(`unexpected fetch to ${url}`, { status: 500 });
    });

    const ctx = createExecutionContext();
    const councilRes = await worker.fetch(
      new Request("https://wizardsofodd.com/api/council", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": clientIp },
        body: JSON.stringify({
          question: secretQuestion,
          wizardIds: ["grumbel", "lorekeeper"],
          cfTurnstileToken: "valid-visitor-token",
        }),
      }),
      workerEnv({
        TIMERS_KEY: TEST_TIMERS_KEY,
        SEARCH_URL: TEST_SEARCH_URL,
        TURNSTILE_SECRET: TEST_TURNSTILE_SECRET,
      }),
      ctx,
    );
    expect(councilRes.status).toBe(200);
    const sse = await readStreamText(councilRes);
    await waitOnExecutionContext(ctx);

    const slugMatch = /event: council\ndata: \{"id":"([^"]+)"\}/.exec(sse);
    expect(slugMatch).not.toBeNull();
    const slug = slugMatch![1]!;
    expect(sse.match(/^event: wizard$/gm) ?? []).toHaveLength(2);
    expect(sse).toContain("event: wizard_delta");
    expect(sse).toContain("event: verdict");
    expect(sse).toContain("event: done");

    // Exercise the generated composition loader (findCouncilById + CouncilTurn child query).
    const shareRes = await fetchWorker(`/c/${slug}`, { TIMERS_KEY: TEST_TIMERS_KEY });
    expect(shareRes.status).toBe(200);

    const after = await readTimersJson();

    // Streamed wizard answers appear as two rows: firstWord and complete.
    expect(rowDelta(before, after, "wizardsofodd::emitWizardTake", "firstWord")).toEqual({ calls: 2, failed: 0 });
    expect(rowDelta(before, after, "wizardsofodd::emitWizardTake", "complete")).toEqual({ calls: 2, failed: 0 });
    // Clerk's verdict, web search, and Turnstile human check.
    expect(rowDelta(before, after, "wizardsofodd::emitVerdict", "complete")).toEqual({ calls: 1, failed: 0 });
    expect(rowDelta(before, after, "websearch::WebSearchApi", "search")).toEqual({ calls: 1, failed: 0 });
    expect(rowDelta(before, after, "turnstile::TurnstileApi", "verifyToken")).toEqual({ calls: 1, failed: 0 });
    // Generated D1 reads (from compositionLoaders + writeFindByIdFn).
    expect(rowDelta(before, after, "wizardsofodd::Council", "findById")).toEqual({ calls: 1, failed: 0 });
    expect(rowDelta(before, after, "wizardsofodd::CouncilTurn", "findByCouncilId")).toEqual({ calls: 1, failed: 0 });
    // Hand-written D1 and KV calls during the council.
    expect(rowDelta(before, after, "wizardsofodd::Council", "insert")).toEqual({ calls: 1, failed: 0 });
    expect(rowDelta(before, after, "wizardsofodd::Council", "advanceToPartial")).toEqual({ calls: 2, failed: 0 });
    expect(rowDelta(before, after, "wizardsofodd::Council", "finalize")).toEqual({ calls: 1, failed: 0 });
    expect(rowDelta(before, after, "wizardsofodd::CouncilTurn", "insert")).toEqual({ calls: 2, failed: 0 });
    expect(rowDelta(before, after, "wizardsofodd::Limit", "list")).toEqual({ calls: 1, failed: 0 });
    expect(rowDelta(before, after, "wizardsofodd::SpendLedger", "admitCouncil")).toEqual({ calls: 1, failed: 0 });
    expect(rowDelta(before, after, "wizardsofodd::SpendLedger", "chargeCouncil")).toEqual({ calls: 3, failed: 0 });
    expect(rowDelta(before, after, "wizardsofodd::SpendLedger", "releaseReservation")).toEqual({ calls: 1, failed: 0 });
    expect(rowDelta(before, after, "wizardsofodd::Controls", "closedState").calls).toBeGreaterThanOrEqual(1);
    expect(rowDelta(before, after, "wizardsofodd::Controls", "isBlocked")).toEqual({ calls: 1, failed: 0 });

    // Fixed names only: never a question, slug, IP, or visitor id.
    for (const row of after.values()) {
      expect(row.name).not.toContain(secretQuestion);
      expect(row.name).not.toContain(slug);
      expect(row.name).not.toContain(clientIp);
      expect(row.kind).not.toContain(slug);
    }

    // Compact text and envelope formats both work, and reading never resets counters.
    const textRes = await fetchWorker(
      "/timers?top=500",
      { TIMERS_KEY: TEST_TIMERS_KEY },
      { headers: { Authorization: `Bearer ${TEST_TIMERS_KEY}` } },
    );
    expect(textRes.status).toBe(200);
    expect(textRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const textBody = await textRes.text();
    expect(textBody).toContain("wizardsofodd::emitWizardTake,firstWord");
    expect(textBody).toContain("wizardsofodd::emitWizardTake,complete");
    expect(textBody).toContain("wizardsofodd::emitVerdict,complete");
    expect(textBody).toContain("websearch::WebSearchApi,search");
    expect(textBody).toContain("turnstile::TurnstileApi,verifyToken");

    const envRes = await fetchWorker(
      "/timers?top=500",
      { TIMERS_KEY: TEST_TIMERS_KEY },
      { headers: { Authorization: `Bearer ${TEST_TIMERS_KEY}`, Accept: "application/vnd.metaobjects.timers+json" } },
    );
    expect(envRes.status).toBe(200);
    const envelope = (await envRes.json()) as TimersEnvelope;
    expect(envelope.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(envelope.copyId).toMatch(/^[0-9a-f]{4}$/);
    const afterSecondRead = await readTimersJson();
    expect(rowDelta(after, afterSecondRead, "wizardsofodd::emitWizardTake", "complete")).toEqual({ calls: 0, failed: 0 });
  });
});

describe("Failure and stopped-call counting", () => {
  const SimpleSchema = z.object({ text: z.string() });

  it("counts outbound Anthropic 429 and 500 errors as failures on completeStructured", async () => {
    const before = await readTimersJson();
    for (const status of [429, 500]) {
      await expect(
        completeStructured({
          apiKey: "test",
          system: "sys",
          messages: [{ role: "user", content: "hi" }],
          model: "claude-opus-5-6",
          maxTokens: 100,
          toolName: "emit_verdict",
          toolSchema: SimpleSchema,
          timerName: "wizardsofodd::emitVerdict",
          fetchImpl: async () => new Response("err", { status }),
        }),
      ).rejects.toBeInstanceOf(AnthropicTransportError);
    }
    const after = await readTimersJson();
    expect(rowDelta(before, after, "wizardsofodd::emitVerdict", "complete")).toEqual({ calls: 2, failed: 2 });
  });

  it("counts a stopped or broken streamed answer as one failure and never as a fast success", async () => {
    const before = await readTimersJson();

    // 1. Consumer breaks early after receiving the first delta.
    const gen = streamStructured({
      apiKey: "test",
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
      model: "claude-sonnet-5-6",
      maxTokens: 100,
      toolName: "emit_wizard_take",
      toolSchema: SimpleSchema,
      streamField: "text",
      timerName: "wizardsofodd::emitWizardTake",
      fetchImpl: async () => anthropicSseToolResponse("emit_wizard_take", { text: "hello world from wizard" }, { chunkSize: 4 }),
    });
    for await (const ev of gen) {
      if (ev.type === "delta") break;
    }

    // 2. Stream breaks after a delta without message_stop.
    const brokenFetch: typeof fetch = async () => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(sseChunk("message_start", { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } }));
          c.enqueue(sseChunk("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", name: "emit_wizard_take", input: {} } }));
          c.enqueue(sseChunk("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"text":"partial' } }));
          c.close();
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    await expect(
      (async () => {
        for await (const _ev of streamStructured({
          apiKey: "test",
          system: "sys",
          messages: [{ role: "user", content: "hi" }],
          model: "claude-sonnet-5-6",
          maxTokens: 100,
          toolName: "emit_wizard_take",
          toolSchema: SimpleSchema,
          streamField: "text",
          timerName: "wizardsofodd::emitWizardTake",
          fetchImpl: brokenFetch,
        })) {
          // consume
        }
      })(),
    ).rejects.toBeInstanceOf(AnthropicTransportError);

    // 3. Pre-aborted signal.
    const ac = new AbortController();
    ac.abort();
    await expect(
      (async () => {
        for await (const _ev of streamStructured({
          apiKey: "test",
          system: "sys",
          messages: [{ role: "user", content: "hi" }],
          model: "claude-sonnet-5-6",
          maxTokens: 100,
          toolName: "emit_wizard_take",
          toolSchema: SimpleSchema,
          streamField: "text",
          timerName: "wizardsofodd::emitWizardTake",
          signal: ac.signal,
        })) {
          // consume
        }
      })(),
    ).rejects.toBeInstanceOf(AnthropicTransportError);

    const after = await readTimersJson();
    expect(rowDelta(before, after, "wizardsofodd::emitWizardTake", "firstWord")).toEqual({ calls: 0, failed: 0 });
    expect(rowDelta(before, after, "wizardsofodd::emitWizardTake", "complete")).toEqual({ calls: 3, failed: 3 });
  });

  it("counts failed web search and Turnstile outages as failures without counting visitor rejections as failures", async () => {
    const before = await readTimersJson();

    const results = await search({
      query: "outage test",
      searchUrl: TEST_SEARCH_URL,
      fetchImpl: async () => new Response("down", { status: 503 }),
    });
    expect(results).toEqual([]);

    const unavailable = await verifyTurnstile({
      token: "tok",
      secret: TEST_TURNSTILE_SECRET,
      fetchImpl: async () => new Response("down", { status: 502 }),
    });
    expect(unavailable).toBe("unavailable");

    const rejected = await verifyTurnstile({
      token: "bad-tok",
      secret: TEST_TURNSTILE_SECRET,
      fetchImpl: async () =>
        new Response(JSON.stringify({ success: false, "error-codes": ["invalid-input-response"] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    expect(rejected).toBe("rejected");

    const after = await readTimersJson();
    expect(rowDelta(before, after, "websearch::WebSearchApi", "search")).toEqual({ calls: 1, failed: 1 });
    expect(rowDelta(before, after, "turnstile::TurnstileApi", "verifyToken")).toEqual({ calls: 2, failed: 1 });
  });
});
