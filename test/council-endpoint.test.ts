import { SELF, env } from "cloudflare:test";
import { describe, it, expect, afterEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import * as workerModule from "../src/index";
import worker, { type Env } from "../src/index";
import { SSE_KEEPALIVE_MS } from "../src/config/council-limits";
import { getDb, schema } from "../src/db/client";
import { hashIp } from "../src/spend/controls";
import { anthropicSseToolResponse } from "./helpers/anthropic-sse";

// vitest-pool-workers 0.16 removed the `fetchMock` export. The canonical
// replacement (per CF's own fixtures/vitest-pool-workers-examples/request-mocking)
// is `vi.spyOn(globalThis, "fetch")` with `vi.restoreAllMocks()` between tests.
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/**
 * Stub global fetch so calls to api.anthropic.com return canned tool_use
 * replies appropriate to whichever tool was forced. The orchestrator now
 * drives Anthropic via tool_use (Phase O); a plain-text reply would fail
 * the structured-output contract.
 *
 * The `text` parameter is reused as the takeMarkdown / verdict takeMarkdown so
 * existing assertions that grep for the canned string continue to pass.
 */
function mockAnthropic(text: string) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    if (url.startsWith("https://api.anthropic.com/")) {
      const body = JSON.parse((init?.body as string) ?? "{}");
      const toolName: string | undefined = body?.tools?.[0]?.name;
      let payload: unknown;
      if (toolName === "emit_wizard_take") {
        payload = {
          stance: "supports",
          takeMarkdown: text,
          oneLineSummary: text.slice(0, 140),
          confidence: 0.5,
          keyClaims: [],
        };
      } else {
        // verdict tool (or, defensively, any other name) gets a VerdictOutput.
        payload = {
          stance: "yes",
          confidence: 0.5,
          takeMarkdown: text,
          dissents: [],
          evidenceQuality: "thin",
        };
      }
      if (body?.stream && toolName) {
        return anthropicSseToolResponse(toolName, payload, { usage: { input_tokens: 1000, output_tokens: 200 } });
      }
      const content = toolName
        ? [{ type: "tool_use", name: toolName, input: payload }]
        : [{ type: "text", text }];
      return new Response(JSON.stringify({ content, usage: { input_tokens: 1000, output_tokens: 200 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    // Any unmocked call should not hit the real network — return 500 so it's loud.
    return new Response(`unmocked fetch to ${url}`, { status: 500 });
  });
}

// The gate refuses a request with no cf-connecting-ip and caps each address, so every
// request here comes from its own address unless a test says otherwise.
let nextHost = 0;
const freshIp = () => `198.51.100.${++nextHost}`;

const today = () => new Date().toISOString().slice(0, 10);

async function readAll(res: Response): Promise<string> {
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

describe("POST /api/council", () => {
  it("streams SSE events: 5 wizards + a verdict", async () => {
    mockAnthropic("a take");
    const res = await SELF.fetch("https://wizardsofodd.com/api/council", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": freshIp() },
      body: JSON.stringify({ question: "should I rewrite it?", cfTurnstileToken: "test-token" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const body = await readAll(res);
    const wizardEvents = body.match(/^event: wizard$/gm) ?? [];
    expect(wizardEvents).toHaveLength(5);
    expect(body).toContain("event: verdict");
    expect(body).toContain("event: done");
    // Wizards stream before the verdict, which streams before done.
    expect(body.indexOf("event: wizard")).toBeLessThan(body.indexOf("event: verdict"));
    expect(body.indexOf("event: verdict")).toBeLessThan(body.indexOf("event: done"));
  });

  it("rejects an empty question with 400", async () => {
    const res = await SELF.fetch("https://wizardsofodd.com/api/council", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": freshIp() },
      body: JSON.stringify({ question: "   " }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Pose a question to the Guild." });
  });

  it.each([
    ["number", { question: 42 }],
    ["boolean true", { question: true }],
    ["boolean false", { question: false }],
    ["array", { question: ["should I?"] }],
    ["object", { question: { text: "should I?" } }],
    ["null", { question: null }],
    ["missing", {}],
    ["null JSON body", null],
  ])("rejects a non-string or missing question (%s) with 400", async (_label, payload) => {
    const res = await SELF.fetch("https://wizardsofodd.com/api/council", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": freshIp() },
      body: JSON.stringify(payload),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Pose a question to the Guild." });
  });

  it("rejects a question over 600 characters with 400", async () => {
    const res = await SELF.fetch("https://wizardsofodd.com/api/council", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": freshIp() },
      body: JSON.stringify({ question: "x".repeat(601) }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Brevity, mortal. Keep it under 600 characters." });
  });

  it("accepts a question of exactly 600 characters past validation", async () => {
    // No Turnstile token, so the request stops at the gate (429) — past the 400 length check.
    const res = await SELF.fetch("https://wizardsofodd.com/api/council", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": freshIp() },
      body: JSON.stringify({ question: "x".repeat(600) }),
    });
    expect(res.status).toBe(429);
  });

  it("returns 429 once the per-visitor daily limit is exhausted", async () => {
    const vid = "11111111-1111-1111-1111-111111111111";
    await getDb(env).insert(schema.spendLedgers).values({ day: today(), scope: `v:${vid}`, councils: 5 });
    const res = await SELF.fetch("https://wizardsofodd.com/api/council", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": freshIp(), cookie: `woo_vid=${vid}` },
      body: JSON.stringify({ question: "one more?", cfTurnstileToken: "test-token" }),
    });
    expect(res.status).toBe(429);
  });

  it("issues a woo_vid cookie on a successful streamed response", async () => {
    mockAnthropic("a take");
    const res = await SELF.fetch("https://wizardsofodd.com/api/council", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": freshIp() },
      body: JSON.stringify({ question: "first visit?", cfTurnstileToken: "test-token" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("woo_vid=");
    // Drain the stream so the spy isn't torn down mid-flight.
    await readAll(res);
  });

  it("tracks the same visitor across requests via the minted cookie", async () => {
    mockAnthropic("a take");
    const first = await SELF.fetch("https://wizardsofodd.com/api/council", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": freshIp() },
      body: JSON.stringify({ question: "first?", cfTurnstileToken: "test-token" }),
    });
    await readAll(first);
    const cookie = first.headers.get("set-cookie")!;
    const vid = cookie.match(/woo_vid=([^;]+)/)![1];

    // Seed this visitor's counter to one below the default cap of 5.
    await getDb(env).update(schema.spendLedgers).set({ councils: 4 }).where(eq(schema.spendLedgers.scope, `v:${vid}`));

    // The 5th request (same cookie) is allowed and streams.
    const second = await SELF.fetch("https://wizardsofodd.com/api/council", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": freshIp(), cookie },
      body: JSON.stringify({ question: "second?", cfTurnstileToken: "test-token" }),
    });
    await readAll(second);
    expect(second.status).toBe(200);

    // The 6th (same cookie) is blocked — the cookie really is tracking the visitor.
    const third = await SELF.fetch("https://wizardsofodd.com/api/council", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": freshIp(), cookie },
      body: JSON.stringify({ question: "third?", cfTurnstileToken: "test-token" }),
    });
    expect(third.status).toBe(429);
  });

  it("returns 429 with the ghost message when cfTurnstileToken is missing", async () => {
    const res = await SELF.fetch("https://wizardsofodd.com/api/council", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": freshIp() },
      body: JSON.stringify({ question: "a real question" }),
    });
    expect(res.status).toBe(429);
    const body = await res.json() as { error: string };
    expect(body.error).toMatch(/ghost/i);
  });

  it("returns 429 with the ghost message when cfTurnstileToken is not a string", async () => {
    const res = await SELF.fetch("https://wizardsofodd.com/api/council", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": freshIp() },
      body: JSON.stringify({ question: "a real question", cfTurnstileToken: 12345 }),
    });
    expect(res.status).toBe(429);
    const body = await res.json() as { error: string };
    expect(body.error).toMatch(/ghost/i);
  });

  it("returns 429 once the per-IP daily limit is exhausted", async () => {
    const scope = `i:${await hashIp("203.0.113.7")}`;
    await getDb(env).insert(schema.spendLedgers).values({ day: today(), scope, councils: 5 });

    const res = await SELF.fetch("https://wizardsofodd.com/api/council", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" },
      body: JSON.stringify({ question: "ip-blocked?", cfTurnstileToken: "test-token" }),
    });
    expect(res.status).toBe(429);
    const body = await res.json() as { error: string };
    expect(body.error).toMatch(/dwelling/i);
  });
});

describe("POST /api/council wizard selection (W2)", () => {
  it("runs only the selected wizards when wizardIds is provided", async () => {
    mockAnthropic("a take");
    const res = await SELF.fetch("https://wizardsofodd.com/api/council", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": freshIp() },
      body: JSON.stringify({ question: "test?", cfTurnstileToken: "test-token", wizardIds: ["grumbel", "pib"] }),
    });
    expect(res.status).toBe(200);
    const text = await readAll(res);
    const wizardFrames = [...text.matchAll(/^event: wizard$/gm)];
    expect(wizardFrames).toHaveLength(2);
    // ...and they are the two selected wizards, not some other pair.
    expect(text).toContain("grumbel");
    expect(text).toContain("pib");
    expect(text).not.toContain("vexil");
  });
});

describe("POST /api/council persistence (Phase A)", () => {
  it("emits an event: council frame carrying a slug before any wizard frame", async () => {
    mockAnthropic("a take");
    const res = await SELF.fetch("https://wizardsofodd.com/api/council", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": freshIp() },
      body: JSON.stringify({ question: "persisted?", cfTurnstileToken: "test-token" }),
    });
    const body = await readAll(res);
    const m = body.match(/event: council\ndata: ({[^\n]+})/);
    expect(m).not.toBeNull();
    const data = JSON.parse(m![1]);
    expect(data.id).toMatch(/^[a-zA-Z0-9]{8}$/);
    expect(body.indexOf("event: council")).toBeLessThan(body.indexOf("event: wizard"));
  });

  it("writes 1 council + 5 turn rows and flips status to complete on success", async () => {
    mockAnthropic("a take");
    const res = await SELF.fetch("https://wizardsofodd.com/api/council", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": freshIp() },
      body: JSON.stringify({ question: "rows please", cfTurnstileToken: "test-token" }),
    });
    const body = await readAll(res);
    const slug = JSON.parse(body.match(/event: council\ndata: ({[^\n]+})/)![1]).id;

    const db = getDb(env);
    const council = (await db.select().from(schema.councils).where(eq(schema.councils.id, slug)))[0];
    expect(council.status).toBe("complete");
    // Phase O: the verdict free text is now persisted via the placeholder
    // VerdictOutput shape (see src/index.ts). Task 8 replaces the placeholder
    // when the orchestrator emits real structured verdicts.
    expect(council.verdictMarkdown).toBe("a take");
    const turns = await db.select().from(schema.councilTurns).where(eq(schema.councilTurns.councilId, slug));
    expect(turns).toHaveLength(5);
  });

  it("produces byte-identical stored council and shared page (/c/:slug & .json) for streaming vs non-streaming replies", async () => {
    const enc = new TextEncoder();
    const sse = (event: string, data: unknown) => enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const takeFor = (n: number) => ({
      stance: "supports",
      takeMarkdown: `Wizard ${n} says **hello** & *world*.`,
      oneLineSummary: `Summary ${n}`,
      confidence: 0.75,
      keyClaims: [`Claim ${n}a`, `Claim ${n}b`],
    });
    const verdict = {
      stance: "yes",
      confidence: 0.8,
      takeMarkdown: "Consensus reached.",
      dissents: [],
      evidenceQuality: "mixed",
      agreements: ["All agreed."],
      splits: [],
      verifyNote: "Check facts.",
    };

    const runCouncil = async (chunkSize: number) => {
      let takeIdx = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
        if (!url.startsWith("https://api.anthropic.com/")) {
          return new Response("no search", { status: 500 });
        }
        const body = JSON.parse(String(init?.body ?? "{}"));
        const toolName: string = body.tools[0].name;
        if (toolName === "emit_wizard_take") {
          const payload = takeFor(++takeIdx);
          return anthropicSseToolResponse(toolName, payload, {
            usage: { input_tokens: 1000, output_tokens: 200 },
            chunkSize,
          });
        }
        return new Response(
          JSON.stringify({ content: [{ type: "tool_use", name: toolName, input: verdict }], usage: { input_tokens: 1000, output_tokens: 200 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });

      const res = await SELF.fetch("https://wizardsofodd.com/api/council", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": freshIp() },
        body: JSON.stringify({ question: "parity check?", cfTurnstileToken: "test-token", wizardIds: ["grumbel", "pib"] }),
      });
      const wire = await readAll(res);
      vi.restoreAllMocks();
      const slug = JSON.parse(wire.match(/event: council\ndata: ({[^\n]+})/)![1]!).id as string;
      return { slug, wire };
    };

    const singleChunk = await runCouncil(10_000);
    const multiChunk = await runCouncil(5);
    expect(multiChunk.wire).toContain("event: wizard_delta");

    const db = getDb(env);
    const stripCouncil = (row: typeof schema.councils.$inferSelect) => ({
      ...row,
      id: "<slug>",
      visitorId: "<vid>",
      ipHash: "<ip>",
      createdAt: 0,
      completedAt: 0,
    });
    const stripTurn = (row: typeof schema.councilTurns.$inferSelect) => ({
      ...row,
      id: 0,
      councilId: "<slug>",
      createdAt: 0,
    });

    const [c1] = await db.select().from(schema.councils).where(eq(schema.councils.id, singleChunk.slug));
    const [c2] = await db.select().from(schema.councils).where(eq(schema.councils.id, multiChunk.slug));
    expect(stripCouncil(c2!)).toEqual(stripCouncil(c1!));

    const t1 = await db.select().from(schema.councilTurns).where(eq(schema.councilTurns.councilId, singleChunk.slug));
    const t2 = await db.select().from(schema.councilTurns).where(eq(schema.councilTurns.councilId, multiChunk.slug));
    expect(t2.map(stripTurn)).toEqual(t1.map(stripTurn));

    // Shared JSON & SSR HTML share pages are byte-identical (modulo the slug + timestamps).
    const json1 = (await (await SELF.fetch(`https://wizardsofodd.com/c/${singleChunk.slug}.json`)).text())
      .replaceAll(singleChunk.slug, "<slug>")
      .replace(/"(createdAt|completedAt)":\d+/g, '"$1":0');
    const json2 = (await (await SELF.fetch(`https://wizardsofodd.com/c/${multiChunk.slug}.json`)).text())
      .replaceAll(multiChunk.slug, "<slug>")
      .replace(/"(createdAt|completedAt)":\d+/g, '"$1":0');
    expect(json2).toBe(json1);

    const html1 = (await (await SELF.fetch(`https://wizardsofodd.com/c/${singleChunk.slug}`)).text()).replaceAll(singleChunk.slug, "<slug>");
    const html2 = (await (await SELF.fetch(`https://wizardsofodd.com/c/${multiChunk.slug}`)).text()).replaceAll(multiChunk.slug, "<slug>");
    expect(html2).toBe(html1);
  });

  it("never stores unvalidated streamed words in D1 when a wizard fails validation", async () => {
    const enc = new TextEncoder();
    const sse = (event: string, data: unknown) => enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    let w1Attempts = 0;
    const promptsSeen: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
      if (!url.startsWith("https://api.anthropic.com/")) {
        return new Response("no search", { status: 500 });
      }
      const body = JSON.parse(String(init?.body ?? "{}"));
      const toolName: string = body.tools[0].name;
      promptsSeen.push(body.messages?.[0]?.content ?? "");
      if (toolName === "emit_wizard_take" && w1Attempts < 2) {
        w1Attempts += 1;
        const bad = { stance: "supports", takeMarkdown: "NEVER_PERSIST_THIS_DRAFT", oneLineSummary: "bad", confidence: 99, keyClaims: [] };
        if (w1Attempts === 1) {
          const json = JSON.stringify(bad);
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(sse("message_start", { type: "message_start", message: { usage: { input_tokens: 100, output_tokens: 1 } } }));
              c.enqueue(sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: toolName, input: {} } }));
              c.enqueue(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: json } }));
              c.enqueue(sse("content_block_stop", { type: "content_block_stop", index: 0 }));
              c.enqueue(sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 50 } }));
              c.enqueue(sse("message_stop", { type: "message_stop" }));
              c.close();
            },
          });
          return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        return new Response(
          JSON.stringify({ content: [{ type: "tool_use", name: toolName, input: bad }], usage: { input_tokens: 100, output_tokens: 50 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const payload =
        toolName === "emit_wizard_take"
          ? { stance: "supports", takeMarkdown: "Valid second wizard.", oneLineSummary: "Valid.", confidence: 0.7, keyClaims: ["ok"] }
          : { stance: "yes", confidence: 0.7, takeMarkdown: "Verdict.", dissents: [], evidenceQuality: "thin" };
      if (body.stream) {
        return anthropicSseToolResponse(toolName, payload, { usage: { input_tokens: 100, output_tokens: 50 } });
      }
      return new Response(
        JSON.stringify({ content: [{ type: "tool_use", name: toolName, input: payload }], usage: { input_tokens: 100, output_tokens: 50 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const res = await SELF.fetch("https://wizardsofodd.com/api/council", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": freshIp() },
      body: JSON.stringify({ question: "failed draft?", cfTurnstileToken: "test-token", wizardIds: ["grumbel", "pib"] }),
    });
    const wire = await readAll(res);
    const slug = JSON.parse(wire.match(/event: council\ndata: ({[^\n]+})/)![1]!).id as string;

    expect(wire).toContain("event: wizard_delta");
    expect(wire).toContain("NEVER_PERSIST_THIS_DRAFT");
    expect(wire).toContain("event: error");

    // Saved D1 turns never contain the unvalidated streamed draft; Grumbel is recorded as error.
    const turns = await getDb(env).select().from(schema.councilTurns).where(eq(schema.councilTurns.councilId, slug));
    expect(turns).toHaveLength(2);
    expect(turns[0]!.kind).toBe("error");
    expect(turns[0]!.takeMarkdown).not.toContain("NEVER_PERSIST_THIS_DRAFT");
    expect(turns[1]!.kind).toBe("wizard");
    // Second wizard's prompt never received the failed draft.
    expect(promptsSeen.every((p) => !p.includes("NEVER_PERSIST_THIS_DRAFT"))).toBe(true);
  });

  it("sends ': waiting' SSE comments roughly every 5 seconds during a 60-second silent verdict", async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
      if (!url.startsWith("https://api.anthropic.com/")) {
        return new Response("no search", { status: 500 });
      }
      const body = JSON.parse(String(init?.body ?? "{}"));
      const toolName: string = body.tools[0].name;
      if (toolName === "emit_verdict") {
        // Hold the verdict silent for 60 full seconds (virtual time).
        await new Promise((r) => setTimeout(r, 60_000));
        return new Response(
          JSON.stringify({
            content: [{
              type: "tool_use",
              name: toolName,
              input: { stance: "yes", confidence: 0.8, takeMarkdown: "Worth the wait.", dissents: [], evidenceQuality: "thin" },
            }],
            usage: { input_tokens: 100, output_tokens: 50 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return anthropicSseToolResponse(
        toolName,
        { stance: "supports", takeMarkdown: "Fast take.", oneLineSummary: "Fast.", confidence: 0.7, keyClaims: ["a"] },
        { usage: { input_tokens: 100, output_tokens: 50 } },
      );
    });

    const bgTasks: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(p: Promise<unknown>) { bgTasks.push(p); },
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext;
    const res = await worker.fetch(
      new Request("https://wizardsofodd.com/api/council", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": freshIp() },
        body: JSON.stringify({ question: "slow verdict?", cfTurnstileToken: "test-token", wizardIds: ["grumbel"] }),
      }),
      env as Env,
      ctx,
    );
    expect(res.status).toBe(200);
    const bodyPromise = readAll(res);
    // Advance 60 seconds in 5-second steps so every keepalive interval fires.
    for (let t = 0; t < 60_000; t += SSE_KEEPALIVE_MS) {
      await vi.advanceTimersByTimeAsync(SSE_KEEPALIVE_MS);
    }
    const wire = await bodyPromise;
    await Promise.all(bgTasks);

    const keepalives = wire.match(/^: waiting$/gm) ?? [];
    expect(keepalives.length).toBeGreaterThanOrEqual(10);
    expect(wire).toContain("event: verdict");
    expect(wire).toContain("Worth the wait.");
    expect(wire).toContain("event: done");
  });

  it("lets a connected visitor's council run past 30 seconds without triggering the detached cutoff", async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
      if (!url.startsWith("https://api.anthropic.com/")) {
        return new Response("no search", { status: 500 });
      }
      const body = JSON.parse(String(init?.body ?? "{}"));
      const toolName: string = body.tools[0].name;
      calls.push(toolName);
      // 15s per call × 3 calls = 45s total (well past 25s detached / 30s waitUntil).
      await new Promise((r) => setTimeout(r, 15_000));
      if (toolName === "emit_verdict") {
        return new Response(
          JSON.stringify({
            content: [{
              type: "tool_use",
              name: toolName,
              input: { stance: "yes", confidence: 0.85, takeMarkdown: "Connected verdict.", dissents: [], evidenceQuality: "mixed" },
            }],
            usage: { input_tokens: 100, output_tokens: 50 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return anthropicSseToolResponse(
        toolName,
        { stance: "supports", takeMarkdown: "Connected take.", oneLineSummary: "Connected.", confidence: 0.7, keyClaims: ["a"] },
        { usage: { input_tokens: 100, output_tokens: 50 } },
      );
    });

    const bgTasks: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(p: Promise<unknown>) { bgTasks.push(p); },
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext;
    const res = await worker.fetch(
      new Request("https://wizardsofodd.com/api/council", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": freshIp() },
        body: JSON.stringify({ question: "long connected?", cfTurnstileToken: "test-token", wizardIds: ["grumbel", "pib"] }),
      }),
      env as Env,
      ctx,
    );
    expect(res.status).toBe(200);
    const bodyPromise = readAll(res);
    for (let t = 0; t < 45_000; t += SSE_KEEPALIVE_MS) {
      await vi.advanceTimersByTimeAsync(SSE_KEEPALIVE_MS);
    }
    const wire = await bodyPromise;
    await Promise.all(bgTasks);

    expect(calls).toEqual(["emit_wizard_take", "emit_wizard_take", "emit_verdict"]);
    expect(wire.match(/^event: wizard$/gm) ?? []).toHaveLength(2);
    expect(wire).toContain("Connected verdict.");
    expect(wire).toContain("event: done");
    const slug = JSON.parse(wire.match(/event: council\ndata: ({[^\n]+})/)![1]!).id as string;
    const [council] = await getDb(env).select().from(schema.councils).where(eq(schema.councils.id, slug));
    expect(council!.status).toBe("complete");
  });

  it("never stores invented citations in D1 when a wizard cites URLs not given to its call", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
      if (!url.startsWith("https://api.anthropic.com/")) {
        return Response.json({
          results: [{ title: "Real Source", url: "https://real.example/doc", content: "grounded" }],
        });
      }
      const body = JSON.parse(String(init?.body ?? "{}"));
      const toolName: string = body.tools[0].name;
      if (toolName === "emit_wizard_take") {
        return anthropicSseToolResponse(toolName, {
          stance: "supports",
          takeMarkdown: "Grounded take.",
          oneLineSummary: "Grounded.",
          confidence: 0.8,
          keyClaims: ["a"],
          citations: [
            { title: "Real Source", url: "https://real.example/doc", snippet: "grounded" },
            { title: "Invented", url: "https://fake.invalid/nope", snippet: "hallucinated" },
          ],
        });
      }
      return Response.json({
        content: [{ type: "tool_use", name: toolName, input: { stance: "yes", confidence: 0.8, takeMarkdown: "v", dissents: [], evidenceQuality: "strong" } }],
        usage: { input_tokens: 100, output_tokens: 50 },
      });
    });

    const res = await SELF.fetch("https://wizardsofodd.com/api/council", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": freshIp() },
      body: JSON.stringify({ question: "honest db?", cfTurnstileToken: "test-token", wizardIds: ["lorekeeper"] }),
    });
    const wire = await readAll(res);
    const slug = JSON.parse(wire.match(/event: council\ndata: ({[^\n]+})/)![1]!).id as string;
    const turns = await getDb(env).select().from(schema.councilTurns).where(eq(schema.councilTurns.councilId, slug));
    expect(turns).toHaveLength(1);
    expect(turns[0]!.citations).toEqual([
      { title: "Real Source", url: "https://real.example/doc", snippet: "grounded" },
    ]);
  });

  it("exports only default from the Worker entry module so plain workerd starts cleanly", () => {
    expect(Object.keys(workerModule)).toEqual(["default"]);
  });
});
