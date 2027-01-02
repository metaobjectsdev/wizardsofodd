import { SELF, env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import worker, { type Env } from "../src/index";
import {
  DETACHED_COUNCIL_TIMEOUT_MS,
  DETACHED_WIZARD_MIN_REMAINING_MS,
  MAX_WIZARDS_PER_COUNCIL,
} from "../src/config/council-limits";
import { getDb, schema } from "../src/db/client";
import type { Limit } from "../src/db/generated/Limit";
import { insertCouncil } from "../src/db/queries";
import { GUILD } from "../src/personas/generated/guild";
import { blockIp, hashIp, isBlocked, KILL_KEY, TRIP_KEY } from "../src/spend/controls";
import { admitCouncil, chargeCouncil, releaseReservation, siteSpend, type Admission } from "../src/spend/ledger";
import {
  councilReserveMicroUsd,
  parseLimits,
  readLimits,
  VERDICT_ATTEMPT_RESERVE_MICRO_USD,
  VERDICT_CALL_RESERVE_MICRO_USD,
  WIZARD_ATTEMPT_RESERVE_MICRO_USD,
  WIZARD_CALL_RESERVE_MICRO_USD,
  type SpendLimits,
} from "../src/spend/limits";
import { CouncilMeter } from "../src/spend/meter";
import { attemptReserveMicroUsd, costMicroUsd, type AnthropicUsage } from "../src/spend/pricing";
import { anthropicSseToolResponse } from "./helpers/anthropic-sse";

const { councils, limits: limitRows, spendLedgers } = schema;
const db = getDb(env);
const USD = 1_000_000;
const URL_COUNCIL = "https://wizardsofodd.com/api/council";
const IP = "203.0.113.50";
const today = () => new Date().toISOString().slice(0, 10);
let SHIPPED_ROWS: Limit[] = [];
let LIMITS!: SpendLimits;
/** Limits so loose that only the one under test can refuse. */
let LOOSE!: SpendLimits;

beforeAll(async () => {
  SHIPPED_ROWS = await db.select().from(limitRows);
  const loaded = await readLimits(db);
  if (!loaded) throw new Error("expected seeded usage_limit rows");
  LIMITS = loaded;
  LOOSE = {
    ...LIMITS,
    councilsPerDay: 1000,
    councilsPerIpPerDay: 1000,
    councilsPerVisitorPerDay: 1000,
    dailyCapMicroUsd: 1000 * USD,
    monthlyCapMicroUsd: 1000 * USD,
    ipDailyCapMicroUsd: 1000 * USD,
    visitorDailyCapMicroUsd: 1000 * USD,
  };
});

beforeEach(async () => {
  await db.delete(limitRows);
  await db.insert(limitRows).values(SHIPPED_ROWS);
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
  it("prices every token class for Sonnet 4.6, Sonnet 5.6, and Opus 5.6, rounding up", () => {
    const sample: AnthropicUsage = {
      input_tokens: 1000,
      output_tokens: 100,
      cache_creation_input_tokens: 100,
      cache_read_input_tokens: 101,
    };
    expect(costMicroUsd("claude-sonnet-4-6", sample)).toBe(3000 + 1500 + 375 + 31);
    expect(costMicroUsd("claude-sonnet-5-6", sample)).toBe(2000 + 1000 + 250 + 11);
    expect(costMicroUsd("claude-opus-5-6", sample)).toBe(4000 + 2000 + 500 + 21);
  });

  it("derives per-model attempt and council reserves from the price table and declared maxTokens", () => {
    // 4,000 input at 5m cache-write rate + 2,048 output tokens:
    expect(WIZARD_ATTEMPT_RESERVE_MICRO_USD).toBe(attemptReserveMicroUsd("claude-sonnet-5-6", 2048));
    expect(WIZARD_ATTEMPT_RESERVE_MICRO_USD).toBe(30_480); // ~3 cents
    expect(VERDICT_ATTEMPT_RESERVE_MICRO_USD).toBe(attemptReserveMicroUsd("claude-opus-5-6", 2048));
    expect(VERDICT_ATTEMPT_RESERVE_MICRO_USD).toBe(60_960); // ~6 cents
    expect(councilReserveMicroUsd(5)).toBe(5 * WIZARD_CALL_RESERVE_MICRO_USD + VERDICT_CALL_RESERVE_MICRO_USD);
  });

  it("throws rather than guessing when asked to price or reserve an unknown model", () => {
    expect(() => costMicroUsd("claude-unknown-9", { input_tokens: 10, output_tokens: 10 })).toThrow(/Unknown model/);
    expect(() => attemptReserveMicroUsd("claude-unknown-9", 2048)).toThrow(/Unknown model/);
  });

  it("knows the price of every model the site calls", () => {
    const files = import.meta.glob("../metaobjects/toolcalls/*.yaml", { query: "?raw", import: "default", eager: true });
    const models = Object.values(files).flatMap((f) => [...String(f).matchAll(/^\s*model:\s*"?([\w.-]+)/gm)].map((m) => m[1]));
    expect(models.length).toBeGreaterThan(0);
    for (const m of models) expect(costMicroUsd(m, { input_tokens: 1, output_tokens: 1 })).not.toBeNull();
  });

  it("refuses questions with the closed-Guild message when a limit row is missing", async () => {
    const calls = mockAnthropic();
    await db.delete(limitRows).where(eq(limitRows.code, "moneyPerDay"));
    expect(await readLimits(db)).toBeNull();
    const res = await ask();
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "The Guild has closed its doors for now." });
    expect(calls).toHaveLength(0);
    expect(await health()).toEqual({ status: 503, body: '{"state":"fault"}' });
  });

  it.each([
    ["counts", { counts: "councils" as const }],
    ["appliesTo", { appliesTo: "visitor" as const }],
    ["per", { per: "month" as const }],
  ])("treats a row whose %s disagrees with what the code enforces as missing", async (_axis, change) => {
    const calls = mockAnthropic();
    await db.update(limitRows).set(change).where(eq(limitRows.code, "moneyPerDay"));
    expect(await readLimits(db)).toBeNull();
    const res = await ask();
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "The Guild has closed its doors for now." });
    expect(calls).toHaveLength(0);
    expect(await health()).toEqual({ status: 503, body: '{"state":"fault"}' });
  });

  it("rejects a bad max in the database CHECK and in parseLimits", async () => {
    await expect(
      db.update(limitRows).set({ max: -1 }).where(eq(limitRows.code, "moneyPerDay")),
    ).rejects.toThrow();
    const withNeg = SHIPPED_ROWS.map((r) => (r.code === "moneyPerDay" ? { ...r, max: -1 } : r));
    const withFloat = SHIPPED_ROWS.map((r) => (r.code === "moneyPerDay" ? { ...r, max: 1.5 } : r));
    const withBlankMsg = SHIPPED_ROWS.map((r) => (r.code === "moneyPerDay" ? { ...r, message: "   " } : r));
    expect(parseLimits(withNeg)).toBeNull();
    expect(parseLimits(withFloat)).toBeNull();
    expect(parseLimits(withBlankMsg)).toBeNull();
  });

  it("keeps the site open when warnAt is missing, while /api/health/spend reports a fault", async () => {
    const calls = mockAnthropic();
    await db.update(limitRows).set({ warnAt: null }).where(eq(limitRows.code, "moneyPerDay"));
    expect(await health()).toEqual({ status: 503, body: '{"state":"fault"}' });
    const res = await ask({ wizardIds: ["pib"] });
    expect(res.status).toBe(200);
    await res.text();
    expect(calls).toHaveLength(2);
  });

  it("still honors the emergency stop when the database cannot be read", async () => {
    const brokenDb = {
      prepare() {
        throw new Error("D1 unreachable");
      },
      batch() {
        throw new Error("D1 unreachable");
      },
    } as unknown as D1Database;
    const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
    const killRes = await worker.fetch(
      new Request(URL_COUNCIL, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": IP },
        body: JSON.stringify({ question: "why?", cfTurnstileToken: "tok" }),
      }),
      { ...env, DB: brokenDb, KILL_SWITCH: "on" } as Env,
      ctx,
    );
    expect(killRes.status).toBe(429);
    expect(await killRes.json()).toEqual({ error: "The Guild has closed its doors for now." });

    const healthRes = await worker.fetch(
      new Request("https://wizardsofodd.com/api/health/spend"),
      { ...env, DB: brokenDb, KILL_SWITCH: "on" } as Env,
      ctx,
    );
    expect(healthRes.status).toBe(503);
    expect(await healthRes.json()).toEqual({ state: "killed" });
  });

  it("fails closed and reports a health fault when the database cannot be read", async () => {
    const calls = mockAnthropic();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const brokenDb = {
      prepare() {
        throw new Error("no such table: usage_limit");
      },
      batch() {
        throw new Error("no such table: usage_limit");
      },
    } as unknown as D1Database;
    const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
    const askRes = await worker.fetch(
      new Request(URL_COUNCIL, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": IP },
        body: JSON.stringify({ question: "why?", cfTurnstileToken: "tok" }),
      }),
      { ...env, DB: brokenDb } as Env,
      ctx,
    );
    expect(askRes.status).toBe(429);
    expect(await askRes.json()).toEqual({ error: "The Guild has closed its doors for now." });
    expect(calls).toHaveLength(0);

    const healthRes = await worker.fetch(
      new Request("https://wizardsofodd.com/api/health/spend"),
      { ...env, DB: brokenDb } as Env,
      ctx,
    );
    expect(healthRes.status).toBe(503);
    expect(await healthRes.json()).toEqual({ state: "fault" });
    expect(errSpy).toHaveBeenCalledTimes(2);
  });

  it("enforces the updated value and message when a Limit row changes", async () => {
    const calls = mockAnthropic();
    await db
      .update(limitRows)
      .set({ max: 1, message: "One question is plenty today." })
      .where(eq(limitRows.code, "questionsPerVisitor"));
    const first = await ask({ wizardIds: ["pib"] });
    expect(first.status).toBe(200);
    await first.text();
    const cookie = first.headers.get("set-cookie")!;
    const second = await ask({ wizardIds: ["pib"] }, { "cf-connecting-ip": "198.51.100.77", cookie });
    expect(second.status).toBe(429);
    expect(await second.json()).toEqual({ error: "One question is plenty today." });
    expect(calls).toHaveLength(2);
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
    ["monthly dollars", { monthlyCapMicroUsd: 3 * 360_000 }, strangers, "month-spend"],
  ] as const)("lets no extra question past the %s in a burst", async (_name, override, who, reason) => {
    const results = await burst(12, { ...LOOSE, ...override }, who);
    expect(admitted(results)).toBe(3);
    expect(results.filter((r) => r === reason)).toHaveLength(9);
    // A refusal takes nothing: not a place, not a dollar.
    expect(await ledger("all")).toMatchObject({ councils: 3, reservedMicroUsd: 3 * 360_000 });
  });

  it("refuses a burst from one source at its dollar cap", async () => {
    const results = await burst(
      12,
      { ...LOOSE, ipDailyCapMicroUsd: 600_000, visitorDailyCapMicroUsd: 600_000 },
      () => ({ ipHash: "h", visitorId: "v" }),
    );
    expect(admitted(results)).toBe(2);
    expect(results.filter((r) => r === "ip-spend")).toHaveLength(10);
  });

  it("checks every limit in ONE database statement on admission", async () => {
    const batchSpy = vi.spyOn(db, "batch");
    const selectSpy = vi.spyOn(db, "select");
    const res = await admitCouncil(db, { ipHash: "h1", visitorId: "v1", reserveMicroUsd: 120_000, limits: LIMITS });
    expect(typeof res).toBe("object");
    expect(batchSpy).toHaveBeenCalledTimes(1);
    // One batch of [INSERT ... ON CONFLICT DO NOTHING, conditional UPDATE ... RETURNING]:
    // the single conditional UPDATE checks every count and dollar limit at once.
    expect(batchSpy.mock.calls[0]![0]).toHaveLength(2);
    // select() is called only to build the embedded subqueries (overALimit, monthTotal),
    // never awaited as a separate statement before the conditional UPDATE.
    for (const r of selectSpy.mock.results) {
      expect(r.type).toBe("return");
    }
  });

  it("counts earlier days of the month, but not a dead council's old reservation", async () => {
    const now = Date.UTC(2026, 4, 20, 12);
    await seed({ day: "2026-05-02", spentMicroUsd: 19 * USD, reservedMicroUsd: 5 * USD });
    await seed({ day: "2026-04-30", spentMicroUsd: 50 * USD });
    const args = { ipHash: "h", visitorId: "v", limits: LIMITS, now };
    expect(await admitCouncil(db, { ...args, reserveMicroUsd: 1 * USD + 1 })).toBe("month-spend");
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
    // 5 Sonnet 5.6 wizard calls (1000*2 + 200*10 = 4000 each) + 1 Opus 5.6 verdict (1000*4 + 200*20 = 8000)
    const cost = 5 * (1000 * 2 + 200 * 10) + (1000 * 4 + 200 * 20);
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
    // Each Sonnet 5.6 wizard call costs $0.03 (30,000), each Opus 5.6 verdict costs $0.06 (60,000) — inside reserves.
    const calls = mockAnthropic({ input_tokens: 0, output_tokens: 3_000 });
    await seed({ spentMicroUsd: 1 * USD });
    for (let i = 0; i < 8; i += 1) {
      await (await ask({ wizardIds: ["pib", "grumbel", "vexil"] }, { "cf-connecting-ip": `198.51.100.${i}` })).text();
      await env.RATE_LIMIT.delete(TRIP_KEY); // the burst trip would stop this sooner
      await db.update(councils).set({ createdAt: 0 });
    }
    const { spentMicroUsd } = await ledger("all");
    expect(spentMicroUsd).toBeLessThanOrEqual(2 * USD);
    expect(spentMicroUsd).toBeGreaterThan(1.5 * USD);
    const wizardCalls = calls.filter((c) => c === "emit_wizard_take").length;
    const verdictCalls = calls.filter((c) => c === "emit_verdict").length;
    expect(spentMicroUsd).toBe(1 * USD + wizardCalls * 30_000 + verdictCalls * 60_000);
  });

  it("charges both attempts when a malformed reply is retried", async () => {
    const calls = mockAnthropic({ input_tokens: 100, output_tokens: 0 }, { not: "a take" });
    const text = await (await ask({ wizardIds: ["pib"] })).text();
    expect(calls).toEqual(["emit_wizard_take", "emit_wizard_take"]);
    expect(text).toContain("event: done");
    // 2 Sonnet 5.6 attempts * (100 * 2) = 400
    expect(await ledger("all")).toMatchObject({ spentMicroUsd: 400, reservedMicroUsd: 0 });
  });

  it("charges each model's worst case when a call's cost is unknown, and nothing for an HTTP error", async () => {
    mockAnthropic(null);
    await (await ask({ wizardIds: ["pib"] })).text();
    const expectedUnknown = WIZARD_ATTEMPT_RESERVE_MICRO_USD + VERDICT_ATTEMPT_RESERVE_MICRO_USD;
    expect((await ledger("all")).spentMicroUsd).toBe(expectedUnknown);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("overloaded", { status: 529 }));
    await (await ask({ wizardIds: ["pib"] })).text();
    expect(await ledger("all")).toMatchObject({ spentMicroUsd: expectedUnknown, reservedMicroUsd: 0 });
  });

  it("refuses more wizards than CouncilRequest.wizardIds allows", async () => {
    const calls = mockAnthropic();
    const wizardIds = GUILD.map((w) => w.id);
    const res = await ask({ wizardIds: wizardIds.slice(0, MAX_WIZARDS_PER_COUNCIL + 1) });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: `The council table seats ${MAX_WIZARDS_PER_COUNCIL} wizards at most. Send some home.` });
    expect(calls).toHaveLength(0);

    const full = await (await ask({ wizardIds: wizardIds.slice(0, MAX_WIZARDS_PER_COUNCIL) })).text();
    expect(full.match(/^event: wizard$/gm)).toHaveLength(MAX_WIZARDS_PER_COUNCIL);
  });

  it("refuses a request with no client address", async () => {
    const res = await ask({}, {});
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: string }).error).toMatch(/calling from/);
  });

  it("finishes the council and releases the reservation when the visitor disconnects", async () => {
    const calls = mockAnthropic();
    const res = await ask();
    await res.body!.cancel();
    await vi.waitFor(async () => {
      expect((await db.select().from(councils))[0].status).toBe("complete");
      expect((await ledger("all")).reservedMicroUsd).toBe(0);
    }, 5000);
    expect(calls).toHaveLength(6);
    expect((await ledger("all")).spentMicroUsd).toBe(
      calls.reduce((sum, name) => sum + (name === "emit_verdict" ? 8000 : 4000), 0),
    );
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
    // 2 Sonnet 5.6 wizards (1000*2 + 200*10 + 100*0.1 = 4010 each) + 1 Opus 5.6 verdict (1000*4 + 200*20 + 100*0.2 = 8020)
    const expectedCost = 2 * (1000 * 2 + 200 * 10 + 10) + (1000 * 4 + 200 * 20 + 20);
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
    // Broken wizard stream = WIZARD_ATTEMPT_RESERVE_MICRO_USD; pib = 4,000; verdict = 8,000.
    expect(await ledger("all")).toMatchObject({
      spentMicroUsd: WIZARD_ATTEMPT_RESERVE_MICRO_USD + 4_000 + 8_000,
      reservedMicroUsd: 0,
    });
  });

  it("finishes the council, saves the verdict, and settles full cost when a visitor leaves mid-stream", async () => {
    const enc = new TextEncoder();
    const sse = (event: string, data: unknown) => enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const calls: string[] = [];
    let releaseRest!: () => void;
    const restReady = new Promise<void>((r) => { releaseRest = r; });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
      if (!url.startsWith("https://api.anthropic.com/")) {
        return new Response("no search", { status: 500 });
      }
      const req = JSON.parse(init?.body as string) as { stream?: boolean; tools: { name: string }[] };
      const name = req.tools[0].name;
      calls.push(name);
      if (name === "emit_verdict") {
        const verdict = { stance: "yes", confidence: 0.8, takeMarkdown: "Saved verdict after lock.", dissents: [], evidenceQuality: "mixed" };
        return Response.json({
          content: [{ type: "tool_use", name, input: verdict }],
          usage: { input_tokens: 1000, output_tokens: 200 },
        });
      }
      if (calls.length === 1) {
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
      }
      return anthropicSseToolResponse(
        name,
        { stance: "supports", takeMarkdown: `Wizard ${calls.length} finished alone.`, oneLineSummary: "alone", confidence: 0.7, keyClaims: ["b"] },
        { usage: { input_tokens: 800, output_tokens: 150 } },
      );
    });

    const bgTasks: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(p: Promise<unknown>) { bgTasks.push(p); },
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext;
    const vid = "44444444-4444-4444-4444-444444444444";
    const res = await worker.fetch(
      new Request(URL_COUNCIL, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": IP, cookie: `woo_vid=${vid}` },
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
    const slug = JSON.parse(seen.match(/event: council\ndata: ({[^\n]+})/)![1]!).id as string;
    await reader.cancel();
    releaseRest();
    await Promise.all(bgTasks);

    // All 3 wizards + verdict ran, and every call's real tokens were booked into all scopes.
    expect(calls).toEqual(["emit_wizard_take", "emit_wizard_take", "emit_wizard_take", "emit_verdict"]);
    const wizardCost = 800 * 2 + 150 * 10; // 3100 each (Sonnet 5.6)
    const verdictCost = 1000 * 4 + 200 * 20; // 8000 (Opus 5.6)
    const totalCost = 3 * wizardCost + verdictCost;
    for (const scope of ["all", `i:${await hashIp(IP)}`, `v:${vid}`]) {
      expect(await ledger(scope)).toMatchObject({ councils: 1, spentMicroUsd: totalCost, reservedMicroUsd: 0 });
    }
    const [saved] = await db.select().from(councils).where(eq(councils.id, slug));
    expect(saved).toMatchObject({ status: "complete", verdictMarkdown: "Saved verdict after lock.", costMicroUsd: totalCost });

    // Saved share page and JSON both show all 3 turns and the verdict.
    const shareHtml = await (await SELF.fetch(`https://wizardsofodd.com/c/${slug}`)).text();
    expect(shareHtml).toContain("Saved verdict after lock.");
    expect(shareHtml).toContain("First wizard speaking live.");
    expect(shareHtml).toContain("Wizard 3 finished alone.");
    const shareJson = (await (await SELF.fetch(`https://wizardsofodd.com/c/${slug}.json`)).json()) as {
      council: { status: string; verdictMarkdown: string };
      turns: unknown[];
    };
    expect(shareJson.council).toMatchObject({ status: "complete", verdictMarkdown: "Saved verdict after lock." });
    expect(shareJson.turns).toHaveLength(3);
  });

  it("hands kept answers to the Clerk when too little detached time remains for another wizard and the verdict", async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const verdictPrompts: string[] = [];
    let wizardCount = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
      if (!url.startsWith("https://api.anthropic.com/")) {
        return new Response("no search", { status: 500 });
      }
      const req = JSON.parse(init?.body as string) as { tools: { name: string }[]; messages: Array<{ content: string }> };
      const name = req.tools[0].name;
      calls.push(name);
      if (name === "emit_wizard_take") {
        wizardCount += 1;
        // Wizard 2 takes enough time to leave less than DETACHED_WIZARD_MIN_REMAINING_MS before the cutoff.
        if (wizardCount === 2) {
          const wizard2Ms = DETACHED_COUNCIL_TIMEOUT_MS - DETACHED_WIZARD_MIN_REMAINING_MS + 1_000;
          await new Promise((r) => setTimeout(r, wizard2Ms));
        }
        return anthropicSseToolResponse(
          name,
          { stance: "supports", takeMarkdown: `Take ${wizardCount}.`, oneLineSummary: `T${wizardCount}`, confidence: 0.7, keyClaims: ["a"] },
          { usage: { input_tokens: 1000, output_tokens: 200 } },
        );
      }
      verdictPrompts.push(req.messages[0]?.content ?? "");
      await new Promise((r) => setTimeout(r, 3_000));
      return Response.json({
        content: [{ type: "tool_use", name, input: { stance: "yes", confidence: 0.75, takeMarkdown: "Partial-roster verdict.", dissents: [], evidenceQuality: "thin" } }],
        usage: { input_tokens: 1000, output_tokens: 200 },
      });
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
        body: JSON.stringify({ question: "short detached window?", cfTurnstileToken: "tok", wizardIds: ["grumbel", "vexil", "pib"] }),
      }),
      env as Env,
      ctx,
    );
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    // Visitor stays through wizard 1, then leaves before wizard 2 finishes.
    while (!seen.includes("event: wizard\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += decoder.decode(value, { stream: true });
    }
    const slug = JSON.parse(seen.match(/event: council\ndata: ({[^\n]+})/)![1]!).id as string;
    await reader.cancel();

    // Advance virtual time so wizard 2 finishes and Clerk writes the verdict before the 25s cutoff.
    await vi.advanceTimersByTimeAsync(DETACHED_COUNCIL_TIMEOUT_MS - DETACHED_WIZARD_MIN_REMAINING_MS + 1_000);
    await vi.advanceTimersByTimeAsync(3_000);
    await Promise.all(bgTasks);

    // Wizard 3 was skipped; Clerk synthesized from wizards 1 & 2.
    expect(calls).toEqual(["emit_wizard_take", "emit_wizard_take", "emit_verdict"]);
    expect(verdictPrompts[0]).toContain("Take 1.");
    expect(verdictPrompts[0]).toContain("Take 2.");
    const [saved] = await db.select().from(councils).where(eq(councils.id, slug));
    expect(saved).toMatchObject({ status: "complete", verdictMarkdown: "Partial-roster verdict." });
    expect(await ledger("all")).toMatchObject({ spentMicroUsd: 2 * 4000 + 8000, reservedMicroUsd: 0 });
    const shareHtml = await (await SELF.fetch(`https://wizardsofodd.com/c/${slug}`)).text();
    expect(shareHtml).toContain("Partial-roster verdict.");
  });

  it("uses the nobody-answered ending without calling the Clerk when no wizard answered and detached time runs short", async () => {
    vi.useFakeTimers();
    const calls: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
      if (!url.startsWith("https://api.anthropic.com/")) {
        return new Response("no search", { status: 500 });
      }
      const name = (JSON.parse(init?.body as string) as { tools: { name: string }[] }).tools[0].name;
      calls.push(name);
      const waitMs = DETACHED_COUNCIL_TIMEOUT_MS - DETACHED_WIZARD_MIN_REMAINING_MS + 1_000;
      await new Promise((r) => setTimeout(r, waitMs));
      return new Response("overloaded", { status: 529 });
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
        body: JSON.stringify({ question: "nobody?", cfTurnstileToken: "tok", wizardIds: ["grumbel", "pib"] }),
      }),
      env as Env,
      ctx,
    );
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    while (!seen.includes("event: council")) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += decoder.decode(value, { stream: true });
    }
    const slug = JSON.parse(seen.match(/event: council\ndata: ({[^\n]+})/)![1]!).id as string;
    await reader.cancel();

    await vi.advanceTimersByTimeAsync(DETACHED_COUNCIL_TIMEOUT_MS - DETACHED_WIZARD_MIN_REMAINING_MS + 1_000);
    await Promise.all(bgTasks);

    expect(calls).toEqual(["emit_wizard_take"]);
    const [saved] = await db.select().from(councils).where(eq(councils.id, slug));
    expect(saved).toMatchObject({ status: "complete", verdictStance: "unanswerable" });
    expect(saved!.verdictMarkdown).toMatch(/no wizard/i);
    expect(await ledger("all")).toMatchObject({ spentMicroUsd: 0, reservedMicroUsd: 0 });
  });

  it("aborts a hanging model call at the detached deadline, keeps finished answers, books worst-case cost, and releases the reservation", async () => {
    for (const mode of ["hang-wizard-2", "hang-wizard-1", "hang-verdict"] as const) {
      vi.useFakeTimers();
      await db.delete(spendLedgers);
      await db.delete(schema.councilTurns);
      await db.delete(councils);

      const calls: string[] = [];
      let abortedCalls = 0;

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
        if (!url.startsWith("https://api.anthropic.com/")) {
          return new Response("no search", { status: 500 });
        }
        const name = (JSON.parse(init?.body as string) as { tools: { name: string }[] }).tools[0].name;
        calls.push(name);
        if (mode === "hang-wizard-1") {
          return new Promise<Response>(() => {
            init?.signal?.addEventListener("abort", () => { abortedCalls += 1; });
          });
        }
        if (mode === "hang-wizard-2") {
          if (calls.length === 1) {
            return anthropicSseToolResponse(
              name,
              { stance: "supports", takeMarkdown: "Kept wizard 1 answer.", oneLineSummary: "kept", confidence: 0.7, keyClaims: ["k1"] },
              { usage: { input_tokens: 1000, output_tokens: 200 } },
            );
          }
          return new Promise<Response>(() => {
            init?.signal?.addEventListener("abort", () => { abortedCalls += 1; });
          });
        }
        // mode === "hang-verdict": wizard 1 finishes after leaving < 15s, then Clerk hangs forever.
        if (name === "emit_wizard_take") {
          const wizard1Ms = DETACHED_COUNCIL_TIMEOUT_MS - DETACHED_WIZARD_MIN_REMAINING_MS + 1_000;
          await new Promise((r) => setTimeout(r, wizard1Ms));
          return anthropicSseToolResponse(
            name,
            { stance: "supports", takeMarkdown: "Kept wizard 1 answer.", oneLineSummary: "kept", confidence: 0.7, keyClaims: ["k1"] },
            { usage: { input_tokens: 1000, output_tokens: 200 } },
          );
        }
        return new Promise<Response>(() => {
          init?.signal?.addEventListener("abort", () => { abortedCalls += 1; });
        });
      });

      const bgTasks: Promise<unknown>[] = [];
      const ctx = {
        waitUntil(p: Promise<unknown>) { bgTasks.push(p); },
        passThroughOnException() {},
        props: {},
      } as unknown as ExecutionContext;
      const vid = "55555555-5555-5555-5555-555555555555";
      const res = await worker.fetch(
        new Request(URL_COUNCIL, {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": IP, cookie: `woo_vid=${vid}` },
          body: JSON.stringify({ question: `hang ${mode}?`, cfTurnstileToken: "tok", wizardIds: ["grumbel", "vexil", "pib"] }),
        }),
        env as Env,
        ctx,
      );
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let seen = "";
      const stopOn = mode === "hang-wizard-2" ? "event: wizard\n" : "event: council";
      while (!seen.includes(stopOn)) {
        const { value, done } = await reader.read();
        if (done) break;
        seen += decoder.decode(value, { stream: true });
      }
      const slug = JSON.parse(seen.match(/event: council\ndata: ({[^\n]+})/)![1]!).id as string;
      await reader.cancel();

      // Advance exactly to the detached deadline (25s), well before Cloudflare's 30s waitUntil cutoff.
      await vi.advanceTimersByTimeAsync(DETACHED_COUNCIL_TIMEOUT_MS);
      await Promise.all(bgTasks);

      expect(abortedCalls, `mode=${mode}`).toBe(1);
      const [saved] = await db.select().from(councils).where(eq(councils.id, slug));
      expect(saved!.status, `mode=${mode}`).toBe("error");
      expect(saved!.completedAt, `mode=${mode}`).not.toBeNull();
      expect(saved!.verdictMarkdown, `mode=${mode}`).toBeNull();

      const expectedCost =
        mode === "hang-wizard-1"
          ? WIZARD_ATTEMPT_RESERVE_MICRO_USD
          : mode === "hang-wizard-2"
            ? 4_000 + WIZARD_ATTEMPT_RESERVE_MICRO_USD
            : 4_000 + VERDICT_ATTEMPT_RESERVE_MICRO_USD;
      const expectedCalls =
        mode === "hang-wizard-1"
          ? ["emit_wizard_take"]
          : mode === "hang-wizard-2"
            ? ["emit_wizard_take", "emit_wizard_take"]
            : ["emit_wizard_take", "emit_verdict"];
      expect(calls, `mode=${mode}`).toEqual(expectedCalls);
      for (const scope of ["all", `i:${await hashIp(IP)}`, `v:${vid}`]) {
        expect(await ledger(scope), `mode=${mode} scope=${scope}`).toMatchObject({
          councils: 1,
          spentMicroUsd: expectedCost,
          reservedMicroUsd: 0,
        });
      }

      const shareJson = (await (await SELF.fetch(`https://wizardsofodd.com/c/${slug}.json`)).json()) as {
        council: { status: string; verdictMarkdown: string | null };
        turns: Array<{ takeMarkdown: string }>;
      };
      expect(shareJson.council.status, `mode=${mode}`).toBe("error");
      const shareHtml = await (await SELF.fetch(`https://wizardsofodd.com/c/${slug}`)).text();
      if (mode === "hang-wizard-1") {
        expect(shareJson.turns, `mode=${mode}`).toHaveLength(0);
        expect(shareHtml, `mode=${mode}`).toContain("The tower went dark during this council");
        expect(shareHtml, `mode=${mode}`).not.toMatch(/takes above/i);
      } else {
        expect(shareJson.turns, `mode=${mode}`).toHaveLength(1);
        expect(shareJson.turns[0]!.takeMarkdown, `mode=${mode}`).toBe("Kept wizard 1 answer.");
        expect(shareHtml, `mode=${mode}`).toContain("Kept wizard 1 answer.");
        expect(shareHtml, `mode=${mode}`).toContain("The takes above are what made it through.");
      }

      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("still enforces mid-council limits after the visitor leaves", async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
      if (!url.startsWith("https://api.anthropic.com/")) {
        return new Response("no search", { status: 500 });
      }
      const name = (JSON.parse(init?.body as string) as { tools: { name: string }[] }).tools[0].name;
      calls.push(name);
      // Flip the kill switch right after wizard 1 finishes so budget.mayCall refuses wizard 2.
      await env.RATE_LIMIT.put(KILL_KEY, "on");
      return anthropicSseToolResponse(
        name,
        { stance: "supports", takeMarkdown: "Wizard 1 before kill switch.", oneLineSummary: "w1", confidence: 0.7, keyClaims: ["a"] },
        { usage: { input_tokens: 1000, output_tokens: 200 } },
      );
    });

    const bgTasks: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(p: Promise<unknown>) { bgTasks.push(p); },
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext;
    const vid = "66666666-6666-6666-6666-666666666666";
    const res = await worker.fetch(
      new Request(URL_COUNCIL, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": IP, cookie: `woo_vid=${vid}` },
        body: JSON.stringify({ question: "limits while detached?", cfTurnstileToken: "tok", wizardIds: ["grumbel", "vexil", "pib"] }),
      }),
      env as Env,
      ctx,
    );
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    while (!seen.includes("event: council")) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += decoder.decode(value, { stream: true });
    }
    const slug = JSON.parse(seen.match(/event: council\ndata: ({[^\n]+})/)![1]!).id as string;
    await reader.cancel();
    await Promise.all(bgTasks);

    expect(calls).toEqual(["emit_wizard_take"]);
    const [saved] = await db.select().from(councils).where(eq(councils.id, slug));
    expect(saved).toMatchObject({ status: "complete", verdictStance: "unanswerable" });
    expect(saved!.verdictMarkdown).toMatch(/Guild had to close/i);
    for (const scope of ["all", `i:${await hashIp(IP)}`, `v:${vid}`]) {
      expect(await ledger(scope)).toMatchObject({ councils: 1, spentMicroUsd: 4_000, reservedMicroUsd: 0 });
    }
  });
});

describe("mid-council limits", () => {
  const usage = (micro: number) => ({ input_tokens: 0, output_tokens: micro / 10 });
  async function meter(limits: SpendLimits = LIMITS, wizards = 5) {
    const ipHash = await hashIp(IP);
    const admission = (await admitCouncil(db, {
      ipHash, visitorId: "v", reserveMicroUsd: councilReserveMicroUsd(wizards), limits,
    })) as Admission;
    const id = await insertCouncil(db, { visitorId: "v", question: "q", ipHash });
    return new CouncilMeter(env, db, id, admission, limits);
  }

  it("stops when the council's own reservation no longer covers the next call", async () => {
    const m = await meter(LIMITS, 1);
    expect(await m.mayCall("wizard")).toBe(true);
    expect(await m.mayCall("verdict")).toBe(true);
    // Spend just over the wizard's call reserve: verdict reserve is now short, wizard still fits.
    await m.onUsage("claude-sonnet-5-6", usage(WIZARD_CALL_RESERVE_MICRO_USD + 10));
    expect(await m.mayCall("verdict")).toBe(false);
    expect(await m.mayCall("wizard")).toBe(true);
    // Spend enough to also drop below the wizard call reserve.
    await m.onUsage("claude-sonnet-5-6", usage(WIZARD_CALL_RESERVE_MICRO_USD + 10));
    expect(await m.mayCall("wizard")).toBe(false);
  });

  it("stops without booking a guess if an unpriced model reaches onUsage", async () => {
    const m = await meter(LIMITS, 1);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await m.onUsage("claude-unpriced-99", { input_tokens: 100, output_tokens: 100 });
    expect(await m.mayCall("wizard")).toBe(false);
    expect((await ledger("all")).spentMicroUsd).toBe(0);
  });

  it("refuses a source at its cap until UTC midnight, without blocking its address", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 4, 20, 12));
    const calls = mockAnthropic();
    const m = await meter();
    await db.update(spendLedgers).set({ spentMicroUsd: 590_010 }).where(eq(spendLedgers.scope, `i:${await hashIp(IP)}`));
    await m.onUsage("claude-sonnet-5-6", usage(15_000));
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
    await m.onUsage("claude-sonnet-5-6", usage(15_000));
    expect(await env.RATE_LIMIT.get(TRIP_KEY)).toBeNull();

    const recent = await insertCouncil(db, { visitorId: "y", question: "q" });
    await db.update(councils).set({ costMicroUsd: 740_000 }).where(eq(councils.id, recent));
    await m.onUsage("claude-sonnet-5-6", usage(15_000));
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
    await m.onUsage("claude-sonnet-5-6", usage(15_000));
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

describe("every limit at its exact edge", () => {
  const usage = (micro: number) => ({ input_tokens: 0, output_tokens: micro / 10 });

  it("questionsPerVisitor: 5th passes, 6th is refused", async () => {
    mockAnthropic();
    const vid = "22222222-2222-2222-2222-222222222222";
    await seed({ scope: `v:${vid}`, councils: LIMITS.councilsPerVisitorPerDay - 1 });
    const last = await ask({ wizardIds: ["pib"] }, { "cf-connecting-ip": "198.51.100.1", cookie: `woo_vid=${vid}` });
    expect(last.status).toBe(200);
    await last.text();
    const next = await ask({ wizardIds: ["pib"] }, { "cf-connecting-ip": "198.51.100.2", cookie: `woo_vid=${vid}` });
    expect(next.status).toBe(429);
    expect(await next.json()).toEqual({ error: LIMITS.messages.visitor });
  });

  it("questionsPerAddress: 5th passes, 6th is refused", async () => {
    mockAnthropic();
    const ip = "198.51.100.10";
    await seed({ scope: `i:${await hashIp(ip)}`, councils: LIMITS.councilsPerIpPerDay - 1 });
    const last = await ask({ wizardIds: ["pib"] }, { "cf-connecting-ip": ip });
    expect(last.status).toBe(200);
    await last.text();
    const next = await ask({ wizardIds: ["pib"] }, { "cf-connecting-ip": ip });
    expect(next.status).toBe(429);
    expect(await next.json()).toEqual({ error: LIMITS.messages.ip });
  });

  it("questionsPerDay: 30th passes, 31st is refused", async () => {
    mockAnthropic();
    await seed({ scope: "all", councils: LIMITS.councilsPerDay - 1 });
    const last = await ask({ wizardIds: ["pib"] }, { "cf-connecting-ip": "198.51.100.20" });
    expect(last.status).toBe(200);
    await last.text();
    const next = await ask({ wizardIds: ["pib"] }, { "cf-connecting-ip": "198.51.100.21" });
    expect(next.status).toBe(429);
    expect(await next.json()).toEqual({ error: LIMITS.messages.global });
  });

  it("moneyPerDay: exact daily cap passes, 1 micro-USD over is refused", async () => {
    mockAnthropic();
    const reserve = councilReserveMicroUsd(1);
    await seed({ scope: "all", spentMicroUsd: LIMITS.dailyCapMicroUsd - reserve });
    const last = await ask({ wizardIds: ["pib"] }, { "cf-connecting-ip": "198.51.100.30" });
    expect(last.status).toBe(200);
    await last.text();

    await db.update(spendLedgers).set({ spentMicroUsd: LIMITS.dailyCapMicroUsd - reserve + 1 }).where(eq(spendLedgers.scope, "all"));
    const next = await ask({ wizardIds: ["pib"] }, { "cf-connecting-ip": "198.51.100.31" });
    expect(next.status).toBe(429);
    expect(await next.json()).toEqual({ error: LIMITS.messages.spend });
  });

  it("moneyPerMonth: exact monthly cap passes, 1 micro-USD over is refused and shows moneyPerMonth message", async () => {
    const now = Date.UTC(2026, 4, 20, 12);
    const reserve = councilReserveMicroUsd(1);
    await seed({ day: "2026-05-01", scope: "all", spentMicroUsd: LIMITS.monthlyCapMicroUsd - reserve });
    expect(await admitCouncil(db, { ipHash: "m1", visitorId: "mv1", reserveMicroUsd: reserve + 1, limits: LIMITS, now })).toBe("month-spend");
    expect(await admitCouncil(db, { ipHash: "m2", visitorId: "mv2", reserveMicroUsd: reserve, limits: LIMITS, now })).toMatchObject({
      day: "2026-05-20",
    });

    // End-to-end: a visitor stopped by the monthly cap (while today is well under the daily cap)
    // reads moneyPerMonth's own message, not moneyPerDay's.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const calls = mockAnthropic();
    const monthlyMsg = "The Guild has used all its candles for the month.";
    await db.update(limitRows).set({ message: monthlyMsg }).where(eq(limitRows.code, "moneyPerMonth"));
    await db.delete(spendLedgers);
    await seed({ day: "2026-05-01", scope: "all", spentMicroUsd: LIMITS.monthlyCapMicroUsd });
    const res = await ask({ wizardIds: ["pib"] }, { "cf-connecting-ip": "198.51.100.35" });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: monthlyMsg });
    expect(calls).toHaveLength(0);
  });

  it("moneyPerVisitor: 1 micro-USD below cap passes, at cap is refused", async () => {
    mockAnthropic();
    const vid = "33333333-3333-3333-3333-333333333333";
    await seed({ scope: `v:${vid}`, spentMicroUsd: LIMITS.visitorDailyCapMicroUsd - 1 });
    const last = await ask({ wizardIds: ["pib"] }, { "cf-connecting-ip": "198.51.100.40", cookie: `woo_vid=${vid}` });
    expect(last.status).toBe(200);
    await last.text();
    // After the call settles, spentMicroUsd >= visitorDailyCapMicroUsd
    const next = await ask({ wizardIds: ["pib"] }, { "cf-connecting-ip": "198.51.100.41", cookie: `woo_vid=${vid}` });
    expect(next.status).toBe(429);
    expect(await next.json()).toEqual({ error: LIMITS.messages.visitorSpend });
  });

  it("moneyPerAddress: 1 micro-USD below cap passes, at cap is refused", async () => {
    mockAnthropic();
    const ip = "198.51.100.45";
    await seed({ scope: `i:${await hashIp(ip)}`, spentMicroUsd: LIMITS.ipDailyCapMicroUsd - 1 });
    const last = await ask({ wizardIds: ["pib"] }, { "cf-connecting-ip": ip });
    expect(last.status).toBe(200);
    await last.text();
    const next = await ask({ wizardIds: ["pib"] }, { "cf-connecting-ip": ip });
    expect(next.status).toBe(429);
    expect(await next.json()).toEqual({ error: LIMITS.messages.ipSpend });
  });

  it("moneyPerHour: at burst cap does not trip, 1 micro-USD over trips", async () => {
    const ipHash = await hashIp(IP);
    const admission = (await admitCouncil(db, {
      ipHash,
      visitorId: "v-burst",
      reserveMicroUsd: councilReserveMicroUsd(5),
      limits: LIMITS,
    })) as Admission;
    const id = await insertCouncil(db, { visitorId: "v-burst", question: "q", ipHash });
    const meter = new CouncilMeter(env, db, id, admission, LIMITS);
    const prior = await insertCouncil(db, { visitorId: "v-prior", question: "q" });
    await db.update(councils).set({ costMicroUsd: LIMITS.burstCapMicroUsd - 15_000 }).where(eq(councils.id, prior));

    await meter.onUsage("claude-sonnet-5-6", usage(15_000));
    expect(await env.RATE_LIMIT.get(TRIP_KEY)).toBeNull();
    expect(await meter.mayCall()).toBe(true);

    // 10 cache-read tokens on Sonnet 5.6 ($0.10/MTok) = 1 micro-USD.
    await meter.onUsage("claude-sonnet-5-6", { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 10 });
    expect(await env.RATE_LIMIT.get(TRIP_KEY)).not.toBeNull();
    expect(await meter.mayCall()).toBe(false);
    const refused = await ask();
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: LIMITS.messages.tripped });
    await meter.close();
  });

  it("turnstileFailuresPerAddress: 2nd failure does not block, 3rd blocks", async () => {
    const ip = "198.51.100.60";
    for (let i = 0; i < LIMITS.turnstileFailuresPerDay - 1; i += 1) {
      const res = await ask({ cfTurnstileToken: undefined }, { "cf-connecting-ip": ip });
      expect(res.status).toBe(429);
      expect(((await res.json()) as { error: string }).error).toMatch(/ghost/);
    }
    expect(await isBlocked(env.RATE_LIMIT, await hashIp(ip))).toBe(false);

    const third = await ask({ cfTurnstileToken: undefined }, { "cf-connecting-ip": ip });
    expect(third.status).toBe(429);
    expect(await isBlocked(env.RATE_LIMIT, await hashIp(ip))).toBe(true);

    const next = await ask({}, { "cf-connecting-ip": ip });
    expect(next.status).toBe(429);
    expect(await next.json()).toEqual({ error: LIMITS.messages.blocked });
  });
});
