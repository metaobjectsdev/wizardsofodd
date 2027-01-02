import { SELF, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import worker, { type Env } from "../src/index";
import { getDb, schema } from "../src/db/client";
import { insertCouncil } from "../src/db/queries";
import { GUILD } from "../src/personas/generated/guild";
import { blockIp, hashIp, isBlocked, KILL_KEY, TRIP_KEY } from "../src/spend/controls";
import { admitCouncil, chargeCouncil, releaseReservation, siteSpend, type Admission } from "../src/spend/ledger";
import { CALL_RESERVE_MICRO_USD, councilReserveMicroUsd, readLimits, type SpendLimits } from "../src/spend/limits";
import { CouncilMeter } from "../src/spend/meter";
import { costMicroUsd, type AnthropicUsage } from "../src/spend/pricing";
import { anthropicSseToolResponse } from "./helpers/anthropic-sse";

const { councils, spendLedgers } = schema;
const db = getDb(env);
const USD = 1_000_000;
const URL_COUNCIL = "https://wizardsofodd.com/api/council";
const IP = "203.0.113.50";
const today = () => new Date().toISOString().slice(0, 10);
const LIMITS = readLimits({});
/** Limits so loose that only the one under test can refuse. */
const LOOSE: SpendLimits = {
  ...LIMITS,
  councilsPerDay: 1000,
  councilsPerIpPerDay: 1000,
  councilsPerVisitorPerDay: 1000,
  dailyCapMicroUsd: 1000 * USD,
  monthlyCapMicroUsd: 1000 * USD,
  sourceDailyCapMicroUsd: 1000 * USD,
};

beforeEach(async () => {
  await db.delete(spendLedgers);
  await db.delete(schema.councilTurns);
  await db.delete(councils);
  for (const { name } of (await env.RATE_LIMIT.list()).keys) await env.RATE_LIMIT.delete(name);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const seed = (row: Partial<typeof spendLedgers.$inferInsert>) =>
  db.insert(spendLedgers).values({ day: today(), scope: "all", ...row });
const ledger = async (scope: string) =>
  (await db.select().from(spendLedgers).where(eq(spendLedgers.scope, scope)))[0];

/** Counts Anthropic calls and answers each with a valid tool call that used `usage`. */
function mockAnthropic(usage: AnthropicUsage | null = { input_tokens: 1000, output_tokens: 200 }, input?: unknown) {
  const calls: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const req = JSON.parse(init?.body as string) as { stream?: boolean; tools: { name: string }[] };
    const name = req.tools[0].name;
    calls.push(name);
    const take = { stance: "supports", takeMarkdown: "t", oneLineSummary: "t", confidence: 0.5, keyClaims: [] };
    const verdict = { stance: "yes", confidence: 0.5, takeMarkdown: "v", dissents: [], evidenceQuality: "thin" };
    const payload = input ?? (name === "emit_verdict" ? verdict : take);
    if (req.stream) {
      return anthropicSseToolResponse(name, payload, { usage });
    }
    const content = [{ type: "tool_use", name, input: payload }];
    return Response.json({ content, usage });
  });
  return calls;
}

const ask = (body: object = {}, headers: Record<string, string> = { "cf-connecting-ip": IP }) =>
  SELF.fetch(URL_COUNCIL, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ question: "why?", cfTurnstileToken: "tok", ...body }),
  });
const health = async () => {
  const res = await SELF.fetch("https://wizardsofodd.com/api/health/spend");
  return { status: res.status, body: await res.text() };
};

describe("pricing", () => {
  it("prices every token class, rounding up", () => {
    expect(
      costMicroUsd("claude-sonnet-4-6", {
        input_tokens: 1000,
        output_tokens: 100,
        cache_creation_input_tokens: 100,
        cache_read_input_tokens: 101,
      }),
    ).toBe(3000 + 1500 + 375 + 31);
  });

  it("knows the price of every model the site calls", () => {
    const files = import.meta.glob("../metaobjects/toolcalls/*.yaml", { query: "?raw", import: "default", eager: true });
    const models = Object.values(files).flatMap((f) => [...String(f).matchAll(/^\s*model:\s*"?([\w.-]+)/gm)].map((m) => m[1]));
    expect(models.length).toBeGreaterThan(0);
    for (const m of models) expect(costMicroUsd(m, { input_tokens: 1, output_tokens: 1 })).not.toBeNull();
  });

  it("falls back to the shipped limits when a var is unreadable, never to no limit", () => {
    expect(readLimits({ DAILY_SPEND_CAP_USD: "lots", GLOBAL_MAX_PER_DAY: "" })).toEqual(LIMITS);
  });
});

describe("admission is atomic", () => {
  const burst = (n: number, limits: SpendLimits, who: (i: number) => { ipHash: string; visitorId: string }) =>
    Promise.all(Array.from({ length: n }, (_, i) => admitCouncil(db, { ...who(i), reserveMicroUsd: 360_000, limits })));
  const admitted = (r: Awaited<ReturnType<typeof burst>>) => r.filter((x) => typeof x !== "string").length;
  const strangers = (i: number) => ({ ipHash: `h${i}`, visitorId: `v${i}` });

  it.each([
    ["global count", { councilsPerDay: 3 }, strangers, "global"],
    ["address count", { councilsPerIpPerDay: 3 }, (i: number) => ({ ipHash: "h", visitorId: `v${i}` }), "ip"],
    ["visitor count", { councilsPerVisitorPerDay: 3 }, (i: number) => ({ ipHash: `h${i}`, visitorId: "v" }), "visitor"],
    ["daily dollars", { dailyCapMicroUsd: 3 * 360_000 }, strangers, "spend"],
    ["monthly dollars", { monthlyCapMicroUsd: 3 * 360_000 }, strangers, "spend"],
  ] as const)("lets no extra question past the %s in a burst", async (_name, override, who, reason) => {
    const results = await burst(12, { ...LOOSE, ...override }, who);
    expect(admitted(results)).toBe(3);
    expect(results.filter((r) => r === reason)).toHaveLength(9);
    // A refusal takes nothing: not a place, not a dollar.
    expect(await ledger("all")).toMatchObject({ councils: 3, reservedMicroUsd: 3 * 360_000 });
  });

  it("refuses a burst from one source at its dollar cap", async () => {
    const results = await burst(12, { ...LOOSE, sourceDailyCapMicroUsd: 600_000 }, () => ({ ipHash: "h", visitorId: "v" }));
    expect(admitted(results)).toBe(2);
    expect(results.filter((r) => r === "ip-spend")).toHaveLength(10);
  });

  it("counts earlier days of the month, but not a dead council's old reservation", async () => {
    const now = Date.UTC(2026, 4, 20, 12);
    await seed({ day: "2026-05-02", spentMicroUsd: 19 * USD, reservedMicroUsd: 5 * USD });
    await seed({ day: "2026-04-30", spentMicroUsd: 50 * USD });
    const args = { ipHash: "h", visitorId: "v", limits: LIMITS, now };
    expect(await admitCouncil(db, { ...args, reserveMicroUsd: 1 * USD + 1 })).toBe("spend");
    expect(await admitCouncil(db, { ...args, reserveMicroUsd: 1 * USD })).toMatchObject({ day: "2026-05-20" });
  });

  it("settles to the real cost and releases the rest", async () => {
    const a = (await admitCouncil(db, { ipHash: "h", visitorId: "v", reserveMicroUsd: 100, limits: LOOSE })) as Admission;
    const id = await insertCouncil(db, { visitorId: "v", question: "q", ipHash: "h" });
    await chargeCouncil(db, a, id, { costMicroUsd: 30, releaseMicroUsd: 30 });
    await releaseReservation(db, a, 70);
    for (const scope of ["all", "i:h", "v:v"]) {
      expect(await ledger(scope)).toMatchObject({ spentMicroUsd: 30, reservedMicroUsd: 0, councils: 1 });
    }
    expect((await db.select().from(councils))[0]).toMatchObject({ ipHash: "h", costMicroUsd: 30 });
  });
});

describe("POST /api/council under the spend guard", () => {
  it("records what a council cost and holds nothing afterwards", async () => {
    const calls = mockAnthropic();
    await (await ask()).text();
    expect(calls).toHaveLength(6);
    const cost = 6 * (1000 * 3 + 200 * 15);
    expect(await ledger("all")).toMatchObject({ councils: 1, spentMicroUsd: cost, reservedMicroUsd: 0 });
    expect((await db.select().from(councils))[0]).toMatchObject({ ipHash: await hashIp(IP), costMicroUsd: cost });
  });

  it("stops spending at the daily limit, before any LLM call", async () => {
    const calls = mockAnthropic();
    await seed({ spentMicroUsd: 2 * USD });
    const res = await ask();
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: string }).error).toMatch(/candles/);
    expect(calls).toHaveLength(0);
  });

  it("never passes the daily limit, whatever is asked", async () => {
    // Every call costs $0.05 here, just inside its reserved worst case.
    const calls = mockAnthropic({ input_tokens: 0, output_tokens: 3_333 });
    await seed({ spentMicroUsd: 1 * USD });
    for (let i = 0; i < 8; i += 1) {
      await (await ask({ wizardIds: ["pib", "grumbel", "vexil"] }, { "cf-connecting-ip": `198.51.100.${i}` })).text();
      await env.RATE_LIMIT.delete(TRIP_KEY); // the burst trip would stop this sooner
      await db.update(councils).set({ createdAt: 0 });
    }
    const { spentMicroUsd } = await ledger("all");
    expect(spentMicroUsd).toBeLessThanOrEqual(2 * USD);
    expect(spentMicroUsd).toBeGreaterThan(1.7 * USD);
    expect(spentMicroUsd).toBe(1 * USD + calls.length * 49_995);
  });

  it("charges both attempts when a malformed reply is retried", async () => {
    const calls = mockAnthropic({ input_tokens: 100, output_tokens: 0 }, { not: "a take" });
    const text = await (await ask({ wizardIds: ["pib"] })).text();
    expect(calls).toEqual(["emit_wizard_take", "emit_wizard_take"]);
    expect(text).toContain("event: done");
    expect(await ledger("all")).toMatchObject({ spentMicroUsd: 600, reservedMicroUsd: 0 });
  });

  it("charges the worst case when a call's cost is unknown, and nothing for an HTTP error", async () => {
    mockAnthropic(null);
    await (await ask({ wizardIds: ["pib"] })).text();
    expect((await ledger("all")).spentMicroUsd).toBe(2 * 30_000);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("overloaded", { status: 529 }));
    await (await ask({ wizardIds: ["pib"] })).text();
    expect(await ledger("all")).toMatchObject({ spentMicroUsd: 2 * 30_000, reservedMicroUsd: 0 });
  });

  it("refuses more wizards than the configured maximum", async () => {
    const calls = mockAnthropic();
    const wizardIds = GUILD.map((w) => w.id);
    const res = await ask({ wizardIds: wizardIds.slice(0, LIMITS.wizardsPerCouncil + 1) });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "The council table seats 7 wizards at most. Send some home." });

    // The var, not a constant, decides.
    const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
    const strict = await worker.fetch(
      new Request(URL_COUNCIL, { method: "POST", body: JSON.stringify({ question: "q", wizardIds: ["pib", "vexil"] }) }),
      { ...env, MAX_WIZARDS_PER_COUNCIL: "1" } as Env,
      ctx,
    );
    expect(strict.status).toBe(400);
    expect(calls).toHaveLength(0);

    const full = await (await ask({ wizardIds: wizardIds.slice(0, LIMITS.wizardsPerCouncil) })).text();
    expect(full.match(/^event: wizard$/gm)).toHaveLength(7);
  });

  it("refuses a request with no client address", async () => {
    const res = await ask({}, {});
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: string }).error).toMatch(/calling from/);
  });

  it("stops paying once the visitor has gone", async () => {
    const calls = mockAnthropic();
    const res = await ask();
    await res.body!.cancel();
    await vi.waitFor(async () => {
      expect((await db.select().from(councils))[0].status).toMatch(/error|complete/);
      expect((await ledger("all")).reservedMicroUsd).toBe(0);
    }, 5000);
    expect((await ledger("all")).spentMicroUsd).toBe(calls.length * 6000);
  });

  it("books identical micro-USD for streaming SSE replies as for non-streaming replies", async () => {
    const enc = new TextEncoder();
    const sse = (event: string, data: unknown) => enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const name = (JSON.parse(init?.body as string) as { tools: { name: string }[] }).tools[0].name;
      calls.push(name);
      if (name === "emit_wizard_take") {
        const json = JSON.stringify({ stance: "supports", takeMarkdown: "streamed take", oneLineSummary: "t", confidence: 0.5, keyClaims: [] });
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(sse("message_start", { type: "message_start", message: { usage: { input_tokens: 1000, output_tokens: 1, cache_read_input_tokens: 100 } } }));
            c.enqueue(sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name, input: {} } }));
            for (let i = 0; i < json.length; i += 8) {
              c.enqueue(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: json.slice(i, i + 8) } }));
            }
            c.enqueue(sse("content_block_stop", { type: "content_block_stop", index: 0 }));
            c.enqueue(sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 200 } }));
            c.enqueue(sse("message_stop", { type: "message_stop" }));
            c.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      const verdict = { stance: "yes", confidence: 0.5, takeMarkdown: "v", dissents: [], evidenceQuality: "thin" };
      return Response.json({
        content: [{ type: "tool_use", name, input: verdict }],
        usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 100 },
      });
    });

    await (await ask({ wizardIds: ["grumbel", "pib"] })).text();
    expect(calls).toEqual(["emit_wizard_take", "emit_wizard_take", "emit_verdict"]);
    // 1000*3 + 200*15 + 100*0.3 = 6030 per call × 3 calls = 18090
    const expectedCost = 3 * (1000 * 3 + 200 * 15 + 30);
    expect(await ledger("all")).toMatchObject({ councils: 1, spentMicroUsd: expectedCost, reservedMicroUsd: 0 });
    expect((await db.select().from(councils))[0]).toMatchObject({ costMicroUsd: expectedCost });
  });

  it("charges worst-case once and makes NO retry when a wizard stream breaks mid-flight", async () => {
    const enc = new TextEncoder();
    const sse = (event: string, data: unknown) => enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const name = (JSON.parse(init?.body as string) as { tools: { name: string }[] }).tools[0].name;
      calls.push(name);
      if (name === "emit_wizard_take" && calls.length === 1) {
        // Broken stream: sends partial delta then EOF without message_delta/message_stop.
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(sse("message_start", { type: "message_start", message: { usage: { input_tokens: 1000, output_tokens: 1 } } }));
            c.enqueue(sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name, input: {} } }));
            c.enqueue(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"takeMarkdown":"cut off' } }));
            c.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      const payload =
        name === "emit_verdict"
          ? { stance: "yes", confidence: 0.5, takeMarkdown: "v", dissents: [], evidenceQuality: "thin" }
          : { stance: "supports", takeMarkdown: "ok", oneLineSummary: "ok", confidence: 0.5, keyClaims: [] };
      const req = JSON.parse(init?.body as string) as { stream?: boolean };
      if (req.stream) {
        return anthropicSseToolResponse(name, payload, { usage: { input_tokens: 1000, output_tokens: 200 } });
      }
      return Response.json({ content: [{ type: "tool_use", name, input: payload }], usage: { input_tokens: 1000, output_tokens: 200 } });
    });

    await (await ask({ wizardIds: ["grumbel", "pib"] })).text();
    // Exactly 1 call for grumbel (no retry!), 1 for pib, 1 for verdict.
    expect(calls).toEqual(["emit_wizard_take", "emit_wizard_take", "emit_verdict"]);
    // Broken stream = 30,000 worst-case; pib + verdict = 2 * 6,000 = 12,000.
    expect(await ledger("all")).toMatchObject({ spentMicroUsd: 30_000 + 12_000, reservedMicroUsd: 0 });
  });

  it("books real tokens for the active wizard and stops further calls when a visitor leaves mid-stream", async () => {
    const enc = new TextEncoder();
    const sse = (event: string, data: unknown) => enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const calls: string[] = [];
    let releaseRest!: () => void;
    const restReady = new Promise<void>((r) => { releaseRest = r; });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const name = (JSON.parse(init?.body as string) as { tools: { name: string }[] }).tools[0].name;
      calls.push(name);
      const take = { stance: "supports", takeMarkdown: "First wizard speaking live.", oneLineSummary: "live", confidence: 0.6, keyClaims: ["a"] };
      const json = JSON.stringify(take);
      const mid = json.indexOf("speaking");
      const stream = new ReadableStream<Uint8Array>({
        async start(c) {
          c.enqueue(sse("message_start", { type: "message_start", message: { usage: { input_tokens: 800, output_tokens: 1 } } }));
          c.enqueue(sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name, input: {} } }));
          c.enqueue(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: json.slice(0, mid) } }));
          await restReady;
          c.enqueue(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: json.slice(mid) } }));
          c.enqueue(sse("content_block_stop", { type: "content_block_stop", index: 0 }));
          c.enqueue(sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 150 } }));
          c.enqueue(sse("message_stop", { type: "message_stop" }));
          c.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    });

    const bgTasks: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(p: Promise<unknown>) { bgTasks.push(p); },
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext;
    const res = await worker.fetch(
      new Request(URL_COUNCIL, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": IP },
        body: JSON.stringify({ question: "why?", cfTurnstileToken: "tok", wizardIds: ["grumbel", "vexil", "pib"] }),
      }),
      env as Env,
      ctx,
    );
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    // Read until the first wizard_delta arrives, then leave mid-stream.
    while (!seen.includes("event: wizard_delta")) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += decoder.decode(value, { stream: true });
    }
    await reader.cancel();
    releaseRest();
    await Promise.all(bgTasks);

    // Only wizard 1 was called; its REAL tokens (800*3 + 150*15 = 4650) were booked.
    expect(calls).toEqual(["emit_wizard_take"]);
    expect(await ledger("all")).toMatchObject({ spentMicroUsd: 800 * 3 + 150 * 15, reservedMicroUsd: 0 });
    expect((await db.select().from(councils))[0].status).toBe("error");
  });
});

describe("mid-council limits", () => {
  const usage = (micro: number) => ({ input_tokens: 0, output_tokens: micro / 15 });
  async function meter(limits: SpendLimits = LIMITS, wizards = 5) {
    const ipHash = await hashIp(IP);
    const admission = (await admitCouncil(db, {
      ipHash, visitorId: "v", reserveMicroUsd: councilReserveMicroUsd(wizards), limits,
    })) as Admission;
    const id = await insertCouncil(db, { visitorId: "v", question: "q", ipHash });
    return new CouncilMeter(env, db, id, admission, limits);
  }

  it("stops when the council's own reservation no longer covers a call", async () => {
    const m = await meter(LIMITS, 1);
    expect(await m.mayCall()).toBe(true);
    await m.onUsage("claude-sonnet-4-6", usage(CALL_RESERVE_MICRO_USD + 15));
    expect(await m.mayCall()).toBe(false);
  });

  it("refuses a source at its cap until UTC midnight, without blocking its address", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 4, 20, 12));
    const calls = mockAnthropic();
    const m = await meter();
    await db.update(spendLedgers).set({ spentMicroUsd: 590_010 }).where(eq(spendLedgers.scope, `i:${await hashIp(IP)}`));
    await m.onUsage("claude-sonnet-4-6", usage(15_000));
    expect(await m.mayCall()).toBe(false);
    expect(await isBlocked(env.RATE_LIMIT, await hashIp(IP))).toBe(false);
    await m.close();

    vi.setSystemTime(Date.UTC(2026, 4, 20, 23, 59, 59));
    const refused = await ask();
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { error: string }).error).toMatch(/This dwelling/);
    expect(calls).toHaveLength(0);

    vi.setSystemTime(Date.UTC(2026, 4, 21));
    const admitted = await ask();
    expect(admitted.status).toBe(200);
    await admitted.text();
    expect(calls).toHaveLength(6);
  });

  it("trips the site when the last hour passes the burst cap, ignoring older spend", async () => {
    const old = await insertCouncil(db, { visitorId: "x", question: "q" });
    await db.update(councils).set({ costMicroUsd: 5 * USD, createdAt: Date.now() - 61 * 60_000 }).where(eq(councils.id, old));
    const m = await meter();
    await m.onUsage("claude-sonnet-4-6", usage(15_000));
    expect(await env.RATE_LIMIT.get(TRIP_KEY)).toBeNull();

    const recent = await insertCouncil(db, { visitorId: "y", question: "q" });
    await db.update(councils).set({ costMicroUsd: 740_000 }).where(eq(councils.id, recent));
    await m.onUsage("claude-sonnet-4-6", usage(15_000));
    expect(await env.RATE_LIMIT.get(TRIP_KEY)).not.toBeNull();
    expect(await m.mayCall()).toBe(false);
    expect((await ask()).status).toBe(429);
    expect(await health()).toEqual({ status: 503, body: '{"state":"tripped"}' });
  });

  it("stops a council in flight when the operator closes the site", async () => {
    const m = await meter();
    await env.RATE_LIMIT.put(KILL_KEY, "on");
    expect(await m.mayCall()).toBe(false);
  });

  it("stops when a charge cannot be recorded", async () => {
    const m = await meter();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(db, "batch").mockRejectedValue(new Error("D1 is down"));
    await m.onUsage("claude-sonnet-4-6", usage(15_000));
    expect(await m.mayCall()).toBe(false);
  });
});

describe("blocked addresses", () => {
  it("refuses a blocked address before Turnstile is checked", async () => {
    await blockIp(env.RATE_LIMIT, await hashIp(IP));
    // With no token, reaching Turnstile would give the ghost message instead.
    const res = await ask({ cfTurnstileToken: undefined });
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: string }).error).toMatch(/no longer answers/);
  });

  it("blocks an address for a week after its third failed Turnstile check", async () => {
    const block = `blk:i:${await hashIp(IP)}`;
    for (let i = 0; i < 2; i += 1) await (await ask({ cfTurnstileToken: undefined })).text();
    expect(await env.RATE_LIMIT.get(block)).toBeNull();
    await (await ask({ cfTurnstileToken: undefined })).text();
    const key = (await env.RATE_LIMIT.list({ prefix: block })).keys[0];
    expect(key.expiration! - Date.now() / 1000).toBeGreaterThan(6.9 * 86_400);
    expect(((await (await ask()).json()) as { error: string }).error).toMatch(/no longer answers/);
  });
});

describe("GET /api/health/spend", () => {
  it.each([
    ["ok", 0, 0, 200],
    ["ok", 0.49, 0, 200],
    ["warn", 0.5, 0, 503],
    ["capped", 2, 0, 503],
    ["warn", 0, 10, 503],
    ["capped", 0, 20, 503],
  ])("is %s at $%d today and $%d earlier this month", async (state, day, month, status) => {
    // The 1st has no earlier day in its month, so put both amounts on one row then.
    const first = `${today().slice(0, 7)}-01`;
    if (first === today()) await seed({ spentMicroUsd: (day + month) * USD });
    else {
      await seed({ spentMicroUsd: day * USD });
      await seed({ day: first, spentMicroUsd: month * USD });
    }
    if (first === today() && month > 0) return expect((await health()).status).toBe(status);
    expect(await health()).toEqual({ status, body: JSON.stringify({ state }) });
  });

  it("is killed while the switch is on, and the site refuses questions", async () => {
    const calls = mockAnthropic();
    await env.RATE_LIMIT.put(KILL_KEY, "on");
    expect(await health()).toEqual({ status: 503, body: '{"state":"killed"}' });
    expect((await ask()).status).toBe(429);
    expect(calls).toHaveLength(0);
    await env.RATE_LIMIT.delete(KILL_KEY);
    expect((await health()).status).toBe(200);
  });

  it("is killed by the deploy-time var too", async () => {
    const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
    const res = await worker.fetch(new Request("https://x.test/api/health/spend"), { ...env, KILL_SWITCH: "on" } as Env, ctx);
    expect(await res.json()).toEqual({ state: "killed" });
  });
});

it("reads settled spend only", async () => {
  await seed({ spentMicroUsd: 5, reservedMicroUsd: 100 });
  expect(await siteSpend(db)).toEqual({ day: 5, month: 5 });
});
