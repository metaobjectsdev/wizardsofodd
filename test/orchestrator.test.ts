import { describe, it, expect } from "vitest";
import { convene, type CouncilEvent } from "../src/council/orchestrator";
import { WIZARDS as GUILD } from "../src/personas/generated/wizards";
import type { WizardOutput } from "../src/db/generated/WizardOutput";
import type { VerdictOutput } from "../src/db/generated/VerdictOutput";
import type { SearchResult } from "../src/llm/web-search";

// ---------- shared canned tool inputs ----------

// `citations` is omitted entirely — WizardOutputInsertSchema treats it as
// optional (Zod's `.optional()` does not accept `null`). The downstream
// orchestrator type carries `string[] | null`, so omission is correct here.
const TAKE_INPUT = {
  stance: "supports",
  takeMarkdown: "a wizardly take",
  oneLineSummary: "a wizardly take",
  confidence: 0.7,
  keyClaims: ["A"],
};

const VERDICT: VerdictOutput = {
  stance: "yes",
  confidence: 0.6,
  takeMarkdown: "the verdict",
  dissents: [],
  evidenceQuality: "thin",
};

function toolResponse(name: string, input: unknown): Response {
  return new Response(
    JSON.stringify({ content: [{ type: "tool_use", name, input }] }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

interface SeenCall {
  toolName: string;
  systemRaw: string | unknown[];
  systemText: string;
  userContent: string;
}

/**
 * Build a fetchImpl that returns canned tool_use responses and records every
 * call. The caller decides per-call: "ok" (return the canned TAKE/VERDICT),
 * "fail" (a malformed 200 with no tool_use → MalformedToolCallError, the error
 * that earns the one reminder-retry), or "transport" (status 500 →
 * AnthropicTransportError, which is NOT retried and NOT turned into a fallback).
 */
function mkFetch(opts: {
  onCall?: (n: number, body: any) => "ok" | "fail" | "transport";
  takeFor?: (wizardIdx: number) => WizardOutput;
  capture?: SeenCall[];
} = {}): typeof fetch {
  let n = 0;
  return (async (_url: unknown, init: RequestInit) => {
    n += 1;
    const body = JSON.parse(init.body as string);
    const toolName: string = body.tools[0].name;
    const systemRaw: string | unknown[] = body.system;
    const systemText = typeof systemRaw === "string"
      ? systemRaw
      : (systemRaw as Array<{ text: string }>).map((b) => b.text).join("\n");
    const userContent: string = body.messages[0]?.content ?? "";
    opts.capture?.push({ toolName, systemRaw, systemText, userContent });
    const decision = opts.onCall?.(n, body) ?? "ok";
    if (decision === "transport") {
      // Transport/API failure (rate limit, overload) → AnthropicTransportError.
      return new Response("nope", { status: 500 });
    }
    if (decision === "fail") {
      // Malformed response: a 200 with no tool_use block → MalformedToolCallError,
      // the error that earns the one reminder-retry.
      return new Response(JSON.stringify({ content: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (toolName === "emit_wizard_take") {
      // Count wizards seen so far (one tool call per wizard, in order).
      const wizardIdx = (opts.capture?.filter((c) => c.toolName === "emit_wizard_take").length ?? 1) - 1;
      const take = opts.takeFor?.(wizardIdx) ?? TAKE_INPUT;
      return toolResponse("emit_wizard_take", take);
    }
    return toolResponse("emit_verdict", VERDICT);
  }) as unknown as typeof fetch;
}

describe("convene", () => {
  it("emits one event per wizard in order, then a verdict", async () => {
    const seen: SeenCall[] = [];
    const fetchImpl = mkFetch({ capture: seen });

    const events: CouncilEvent[] = [];
    for await (const ev of convene({ question: "rewrite?", apiKey: "x", fetchImpl })) {
      events.push(ev);
    }

    const wizardEvents = events.filter((e) => e.event === "wizard");
    expect(wizardEvents).toHaveLength(GUILD.length);
    expect(wizardEvents.map((e) => (e as Extract<CouncilEvent, { event: "wizard" }>).data.wizardId)).toEqual(
      GUILD.map((p) => p.id),
    );
    const last = events[events.length - 1];
    expect(last.event).toBe("verdict");
    if (last.event === "verdict") {
      expect(last.data.verdict.takeMarkdown).toBe("the verdict");
    }
    const firstWizard = wizardEvents[0];
    if (firstWizard.event === "wizard") {
      expect(firstWizard.data.take.takeMarkdown).toBe("a wizardly take");
    }
    // One tool call per wizard + one for the verdict
    expect(seen).toHaveLength(GUILD.length + 1);
    // Each wizard sees the accumulating prior replies (regression guard: not passing []).
    const seenPriors = seen
      .filter((c) => c.toolName === "emit_wizard_take")
      .map((c) => (c.userContent.match(/^- /gm) ?? []).length);
    expect(seenPriors).toEqual(GUILD.map((_, i) => i));
  });

  it("emits an error event if a wizard call throws (after the retry), then continues to verdict", async () => {
    // Each wizard call gets ONE retry — to truly fail wizard #2, we must fail
    // BOTH its first attempt AND its retry.
    // Wizard 1: succeeds on call 1.
    // Wizard 2: fails on calls 2 and 3 (initial + retry).
    // Everyone after that, and the verdict, succeeds.
    const fetchImpl = mkFetch({
      onCall: (n) => (n === 2 || n === 3 ? "fail" : "ok"),
    });

    const events: CouncilEvent[] = [];
    for await (const ev of convene({ question: "q", apiKey: "x", fetchImpl })) {
      events.push(ev);
    }

    expect(events.some((e) => e.event === "error")).toBe(true);
    expect(events.filter((e) => e.event === "wizard")).toHaveLength(GUILD.length - 1);
    const last = events[events.length - 1];
    expect(last.event).toBe("verdict");
  });
});

describe("convene with search", () => {
  it("calls searchClient exactly ONCE before the loop and shares results with ALL wizards", async () => {
    const searchCalls: string[] = [];
    const fakeSources: SearchResult[] = [
      { title: "S1", url: "https://x/1", content: "snippet 1" },
      { title: "S2", url: "https://x/2", content: "snippet 2" },
    ];
    const searchClient = async (query: string): Promise<SearchResult[]> => {
      searchCalls.push(query);
      return fakeSources;
    };

    const seen: SeenCall[] = [];
    const fetchImpl = mkFetch({ capture: seen });

    const events: CouncilEvent[] = [];
    for await (const ev of convene({ question: "what should I do?", apiKey: "x", fetchImpl, search: searchClient })) {
      events.push(ev);
    }

    // searchClient is called EXACTLY ONCE (before the loop), with the user's question
    expect(searchCalls).toEqual(["what should I do?"]);
    // EVERY wizard's call received the Sources block — one search, shared
    const wizardCalls = seen.filter((c) => c.toolName === "emit_wizard_take");
    expect(wizardCalls).toHaveLength(GUILD.length);
    for (const wc of wizardCalls) {
      expect(wc.userContent).toContain("## Sources");
    }
    expect(events.filter((e) => e.event === "wizard")).toHaveLength(GUILD.length);
  });

  it("does not call searchClient when one is not provided (backward compatible)", async () => {
    const seen: SeenCall[] = [];
    const fetchImpl = mkFetch({ capture: seen });
    const events: CouncilEvent[] = [];
    for await (const ev of convene({ question: "q", apiKey: "x", fetchImpl })) {
      events.push(ev);
    }
    // One call per wizard + the verdict, with no search calls
    expect(seen).toHaveLength(GUILD.length + 1);
    expect(events.filter((e) => e.event === "wizard")).toHaveLength(GUILD.length);
  });

  it("a search failure (returns []) does not break the council — all wizards continue without sources", async () => {
    const searchClient = async (): Promise<SearchResult[]> => []; // simulates timeout/network failure
    const seen: SeenCall[] = [];
    const fetchImpl = mkFetch({ capture: seen });
    const events: CouncilEvent[] = [];
    for await (const ev of convene({ question: "q", apiKey: "x", fetchImpl, search: searchClient })) {
      events.push(ev);
    }
    expect(events.filter((e) => e.event === "wizard")).toHaveLength(GUILD.length);
    expect(events[events.length - 1].event).toBe("verdict");
    // No wizard call should contain a Sources block because the search returned empty
    const wizardCalls = seen.filter((c) => c.toolName === "emit_wizard_take");
    for (const wc of wizardCalls) {
      expect(wc.userContent).not.toContain("## Sources");
    }
  });
});

describe("convene with prompt caching", () => {
  it("passes the wizard system prompt as a SystemBlock[] with cache_control: ephemeral", async () => {
    const seen: SeenCall[] = [];
    const fetchImpl = mkFetch({ capture: seen });
    const events: CouncilEvent[] = [];
    for await (const ev of convene({ question: "q?", apiKey: "x", fetchImpl })) {
      events.push(ev);
    }
    // The wizards' calls are blocks with cache_control. The verdict, called last, stays a string.
    expect(seen).toHaveLength(GUILD.length + 1);
    for (let i = 0; i < GUILD.length; i++) {
      const sys = seen[i].systemRaw;
      expect(Array.isArray(sys), `wizard ${i} system should be SystemBlock[]`).toBe(true);
      const arr = sys as Array<{ type: string; text: string; cache_control?: { type: string } }>;
      expect(arr).toHaveLength(1);
      expect(arr[0].type).toBe("text");
      expect(arr[0].cache_control).toEqual({ type: "ephemeral" });
      expect(arr[0].text.length).toBeGreaterThan(0);
    }
    expect(typeof seen[GUILD.length].systemRaw).toBe("string"); // verdict stays a string
  });
});

describe("convene verdict fallback", () => {
  it("yields a synthetic unanswerable verdict when both the verdict call and its retry fail", async () => {
    // Every wizard succeeds. The verdict's first call and its retry both fail.
    const fetchImpl = mkFetch({
      onCall: (n) => (n > GUILD.length ? "fail" : "ok"),
    });
    const events: CouncilEvent[] = [];
    for await (const ev of convene({ question: "q", apiKey: "x", fetchImpl })) {
      events.push(ev);
    }
    const last = events[events.length - 1];
    expect(last.event).toBe("verdict");
    if (last.event === "verdict") {
      expect(last.data.verdict.stance).toBe("unanswerable");
      expect(last.data.verdict.confidence).toBe(0);
      expect(last.data.verdict.evidenceQuality).toBe("none");
    }
  });

  it("emits an honest empty-council verdict WITHOUT calling the Clerk when every wizard fails", async () => {
    // Every wizard call (initial + retry) fails, so no take is produced. The
    // Clerk must NOT be invoked on an empty take-list; the orchestrator emits a
    // canned 'nobody answered' verdict instead.
    const seen: SeenCall[] = [];
    const fetchImpl = mkFetch({ onCall: () => "fail", capture: seen });
    const events: CouncilEvent[] = [];
    for await (const ev of convene({ question: "q", apiKey: "x", fetchImpl })) {
      events.push(ev);
    }
    expect(events.filter((e) => e.event === "wizard")).toHaveLength(0);
    expect(events.filter((e) => e.event === "error")).toHaveLength(GUILD.length);
    const last = events[events.length - 1];
    expect(last.event).toBe("verdict");
    if (last.event === "verdict") {
      expect(last.data.verdict.stance).toBe("unanswerable");
      expect(last.data.verdict.takeMarkdown).toMatch(/no wizard/i);
    }
    // The Clerk (emit_verdict) was never called — no take-list to synthesize.
    expect(seen.some((c) => c.toolName === "emit_verdict")).toBe(false);
  });
});

describe("convene transport errors (not retried, not fabricated)", () => {
  it("surfaces a wizard transport failure as an error event, without a retry", async () => {
    // Wizard 2's first call hits a transport error (500). A reminder can't fix a
    // rate limit, so it must NOT be retried — the failure consumes ONE call,
    // wizard 3 runs on the next call, and all the others still answer.
    const seen: SeenCall[] = [];
    const fetchImpl = mkFetch({ onCall: (n) => (n === 2 ? "transport" : "ok"), capture: seen });
    const events: CouncilEvent[] = [];
    for await (const ev of convene({ question: "q", apiKey: "x", fetchImpl })) {
      events.push(ev);
    }
    expect(events.some((e) => e.event === "error")).toBe(true);
    expect(events.filter((e) => e.event === "wizard")).toHaveLength(GUILD.length - 1);
    // One take call per wizard (no extra retry call for the failed one), then the verdict.
    expect(seen.filter((c) => c.toolName === "emit_wizard_take")).toHaveLength(GUILD.length);
    expect(events[events.length - 1].event).toBe("verdict");
  });

  it("emits an honest 'temporary problem' verdict — NOT the canned fallback — on a verdict transport error", async () => {
    // Every wizard succeeds; the verdict call hits a transport
    // error. The canned fallback is only for a MALFORMED double-failure, so this
    // propagates and the orchestrator surfaces an honest, distinct message
    // instead of crashing the stream or faking a deliberation outcome.
    const fetchImpl = mkFetch({ onCall: (n) => (n === GUILD.length + 1 ? "transport" : "ok") });
    const events: CouncilEvent[] = [];
    for await (const ev of convene({ question: "q", apiKey: "x", fetchImpl })) {
      events.push(ev);
    }
    const last = events[events.length - 1];
    expect(last.event).toBe("verdict");
    if (last.event === "verdict") {
      expect(last.data.verdict.takeMarkdown).toMatch(/temporary problem/i);
      expect(last.data.verdict.takeMarkdown).not.toMatch(/could not reach a decision/i);
    }
  });
});

// The follow-up (clarify) feature was removed; convene is the only council flow.
