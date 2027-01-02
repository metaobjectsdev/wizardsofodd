import { describe, it, expect } from "vitest";
import { convene, type CouncilEvent } from "../src/council/orchestrator";
import { GUILD } from "../src/personas/generated/guild";
import type { WizardOutput } from "../src/db/generated/WizardOutput";
import type { VerdictOutput } from "../src/db/generated/VerdictOutput";
import type { SearchResult } from "../src/llm/web-search";
import { anthropicSseToolResponse } from "./helpers/anthropic-sse";

// ---------- shared canned tool inputs ----------

// `citations` is omitted entirely — WizardOutputInsertSchema treats it as
// optional (Zod's `.optional()` does not accept `null`). The downstream
// orchestrator type carries `string[] | null`, so omission is correct here.
const TAKE_INPUT: WizardOutput = {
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
      if (body.stream) return anthropicSseToolResponse(toolName, null, { omitToolUse: true });
      return new Response(JSON.stringify({ content: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (toolName === "emit_wizard_take") {
      // Count wizards seen so far (one tool call per wizard, in order).
      const wizardIdx = (opts.capture?.filter((c) => c.toolName === "emit_wizard_take").length ?? 1) - 1;
      const take = opts.takeFor?.(wizardIdx) ?? TAKE_INPUT;
      return body.stream
        ? anthropicSseToolResponse("emit_wizard_take", take)
        : toolResponse("emit_wizard_take", take);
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
  it("runs search ONCE in parallel: non-search wizards start immediately, usesSearch waits, later wizards get sources", async () => {
    const searchCalls: string[] = [];
    const fakeSources: SearchResult[] = [
      { title: "S1", url: "https://x/1", content: "snippet 1" },
      { title: "S2", url: "https://x/2", content: "snippet 2" },
    ];
    let resolveSearch!: (res: SearchResult[]) => void;
    const searchDeferred = new Promise<SearchResult[]>((r) => { resolveSearch = r; });
    const searchClient = (query: string): Promise<SearchResult[]> => {
      searchCalls.push(query);
      return searchDeferred;
    };

    const seen: SeenCall[] = [];
    const callOrder: string[] = [];
    const roster = GUILD.filter((w) => ["grumbel", "vexil", "lorekeeper", "ozzimandias"].includes(w.id));
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const toolName: string = body.tools[0].name;
      const systemRaw: string | unknown[] = body.system;
      const systemText = typeof systemRaw === "string"
        ? systemRaw
        : (systemRaw as Array<{ text: string }>).map((b) => b.text).join("\n");
      const userContent: string = body.messages[0]?.content ?? "";
      seen.push({ toolName, systemRaw, systemText, userContent });
      if (toolName === "emit_wizard_take") {
        const idx = seen.filter((c) => c.toolName === "emit_wizard_take").length - 1;
        const wiz = roster[idx]!;
        callOrder.push(`wizard:${wiz.id}`);
        // Resolve search while Grumbel (wizard 0) is finishing — proves Grumbel
        // started BEFORE search settled, while Vexil, Lorekeeper, and Ozzimandias get sources.
        if (wiz.id === "grumbel") {
          resolveSearch(fakeSources);
          await Promise.resolve();
        }
        return anthropicSseToolResponse("emit_wizard_take", TAKE_INPUT);
      }
      return toolResponse("emit_verdict", VERDICT);
    }) as unknown as typeof fetch;

    const events: CouncilEvent[] = [];
    for await (const ev of convene({ question: "what should I do?", apiKey: "x", wizards: roster, fetchImpl, search: searchClient })) {
      events.push(ev);
    }

    // searchClient is called EXACTLY ONCE with the visitor's question.
    expect(searchCalls).toEqual(["what should I do?"]);
    // Speaking order is preserved exactly as chosen.
    expect(callOrder).toEqual(["wizard:grumbel", "wizard:vexil", "wizard:lorekeeper", "wizard:ozzimandias"]);
    const wizardCalls = seen.filter((c) => c.toolName === "emit_wizard_take");
    expect(wizardCalls).toHaveLength(4);
    // Grumbel started while search was still pending; Vexil, Lorekeeper, and Ozzimandias received sources.
    expect(wizardCalls[0]!.userContent).not.toContain("## Sources");
    expect(wizardCalls[1]!.userContent).toContain("## Sources");
    expect(wizardCalls[2]!.userContent).toContain("## Sources");
    expect(wizardCalls[3]!.userContent).toContain("## Sources");
    expect(events.filter((e) => e.event === "wizard")).toHaveLength(4);
  });

  it("blocks a usesSearch wizard (The Lorekeeper) until search settles, even when seated first", async () => {
    const fakeSources: SearchResult[] = [{ title: "S1", url: "https://x/1", content: "snippet 1" }];
    let searchSettled = false;
    const searchClient = async (): Promise<SearchResult[]> => {
      await new Promise((r) => setTimeout(r, 40));
      searchSettled = true;
      return fakeSources;
    };
    const roster = GUILD.filter((w) => ["lorekeeper", "pib"].includes(w.id));
    const seen: SeenCall[] = [];
    let lorekeeperSawSettled = false;
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const toolName: string = body.tools[0].name;
      const userContent: string = body.messages[0]?.content ?? "";
      seen.push({ toolName, systemRaw: body.system, systemText: "", userContent });
      if (toolName === "emit_wizard_take" && seen.length === 1) {
        lorekeeperSawSettled = searchSettled;
      }
      return toolName === "emit_wizard_take"
        ? anthropicSseToolResponse("emit_wizard_take", TAKE_INPUT)
        : toolResponse(toolName, VERDICT);
    }) as unknown as typeof fetch;

    for await (const _ev of convene({ question: "facts?", apiKey: "x", wizards: roster, fetchImpl, search: searchClient })) {
      // drain
    }
    expect(lorekeeperSawSettled).toBe(true);
    const wizardCalls = seen.filter((c) => c.toolName === "emit_wizard_take");
    expect(wizardCalls[0]!.userContent).toContain("## Sources");
    expect(wizardCalls[1]!.userContent).toContain("## Sources");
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

describe("convene streaming deltas & failed-reply isolation", () => {
  const enc = new TextEncoder();
  const sse = (event: string, data: unknown) => enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  function streamToolResponse(toolName: string, json: string, opts: { omitStop?: boolean; chunkSize?: number } = {}): Response {
    const chunkSize = opts.chunkSize ?? 6;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(sse("message_start", { type: "message_start", message: { usage: { input_tokens: 100, output_tokens: 1 } } }));
        c.enqueue(sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: toolName, input: {} } }));
        for (let i = 0; i < json.length; i += chunkSize) {
          c.enqueue(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: json.slice(i, i + chunkSize) } }));
        }
        c.enqueue(sse("content_block_stop", { type: "content_block_stop", index: 0 }));
        if (!opts.omitStop) {
          c.enqueue(sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 50 } }));
          c.enqueue(sse("message_stop", { type: "message_stop" }));
        }
        c.close();
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }

  it("emits wizard_delta pieces before the validated wizard frame", async () => {
    const roster = GUILD.slice(0, 1);
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const toolName: string = body.tools[0].name;
      if (toolName === "emit_wizard_take") {
        return streamToolResponse("emit_wizard_take", JSON.stringify(TAKE_INPUT));
      }
      return toolResponse("emit_verdict", VERDICT);
    };

    const events: CouncilEvent[] = [];
    for await (const ev of convene({ question: "q?", apiKey: "x", wizards: roster, fetchImpl })) {
      events.push(ev);
    }
    const deltas = events.filter((e) => e.event === "wizard_delta");
    expect(deltas.length).toBeGreaterThan(1);
    const joined = deltas.map((d) => (d.event === "wizard_delta" ? d.data.delta : "")).join("");
    expect(joined).toBe(TAKE_INPUT.takeMarkdown);
    const firstWizardIdx = events.findIndex((e) => e.event === "wizard");
    const lastDeltaIdx = events.map((e) => e.event).lastIndexOf("wizard_delta");
    expect(lastDeltaIdx).toBeLessThan(firstWizardIdx);
  });

  it("never passes unvalidated streamed draft words to the next wizard or Clerk after validation fails", async () => {
    const roster = GUILD.slice(0, 2);
    const promptsSeen: Array<{ tool: string; user: string }> = [];
    let wizard1Calls = 0;
    const badDraft = { ...TAKE_INPUT, takeMarkdown: "SECRET_UNVALIDATED_DRAFT_WORDS", confidence: 42 };

    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const toolName: string = body.tools[0].name;
      const user: string = body.messages[0]?.content ?? "";
      promptsSeen.push({ tool: toolName, user });
      if (toolName === "emit_wizard_take") {
        // Wizard 1 fails both attempt 1 (streaming deltas) and attempt 2 (non-streaming retry).
        if (wizard1Calls < 2) {
          wizard1Calls += 1;
          if (wizard1Calls === 1) {
            return streamToolResponse("emit_wizard_take", JSON.stringify(badDraft));
          }
          return toolResponse("emit_wizard_take", badDraft);
        }
        return streamToolResponse("emit_wizard_take", JSON.stringify(TAKE_INPUT));
      }
      return toolResponse("emit_verdict", VERDICT);
    };

    const events: CouncilEvent[] = [];
    for await (const ev of convene({ question: "q?", apiKey: "x", wizards: roster, fetchImpl })) {
      events.push(ev);
    }

    // Wizard 1 streamed deltas, then failed validation twice -> emitted error (never wizard).
    expect(events.some((e) => e.event === "wizard_delta" && e.data.wizardId === roster[0]!.id)).toBe(true);
    expect(events.some((e) => e.event === "error" && e.data.wizardId === roster[0]!.id)).toBe(true);
    expect(events.some((e) => e.event === "wizard" && e.data.wizardId === roster[0]!.id)).toBe(false);

    // Neither Wizard 2 nor the Clerk ever received the failed draft words.
    const wizard2Call = promptsSeen.filter((p) => p.tool === "emit_wizard_take")[2]!;
    const verdictCall = promptsSeen.find((p) => p.tool === "emit_verdict")!;
    expect(wizard2Call.user).not.toContain("SECRET_UNVALIDATED_DRAFT_WORDS");
    expect(verdictCall.user).not.toContain("SECRET_UNVALIDATED_DRAFT_WORDS");
  });

  it("makes NO second call when a wizard stream breaks mid-flight, and continues to the next wizard", async () => {
    const roster = GUILD.slice(0, 2);
    let takeCalls = 0;
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const toolName: string = body.tools[0].name;
      if (toolName === "emit_wizard_take") {
        takeCalls += 1;
        if (takeCalls === 1) {
          return streamToolResponse("emit_wizard_take", JSON.stringify(TAKE_INPUT), { omitStop: true });
        }
        return streamToolResponse("emit_wizard_take", JSON.stringify(TAKE_INPUT));
      }
      return toolResponse("emit_verdict", VERDICT);
    };

    const events: CouncilEvent[] = [];
    for await (const ev of convene({ question: "q?", apiKey: "x", wizards: roster, fetchImpl })) {
      events.push(ev);
    }

    // Exactly 1 call for wizard 1 (no retry!) + 1 call for wizard 2 = 2 take calls.
    expect(takeCalls).toBe(2);
    expect(events.some((e) => e.event === "error" && e.data.wizardId === roster[0]!.id)).toBe(true);
    expect(events.some((e) => e.event === "wizard" && e.data.wizardId === roster[1]!.id)).toBe(true);
    expect(events[events.length - 1]!.event).toBe("verdict");
  });
});

describe("convene honest sources (citation filtering)", () => {
  it("strips citations from a wizard that spoke before search settled, keeps Lorekeeper's real sources, and drops invented URLs beside real ones", async () => {
    const realSources: SearchResult[] = [
      { title: "Real Doc", url: "https://example.org", content: "grounded snippet" },
      { title: "Footnote Two", url: "https://example.org/two", content: "second snippet" },
    ];
    let resolveSearch!: (res: SearchResult[]) => void;
    const searchDeferred = new Promise<SearchResult[]>((r) => { resolveSearch = r; });

    const roster = GUILD.filter((w) => ["grumbel", "lorekeeper", "ozzimandias"].includes(w.id));
    let wizardIdx = 0;

    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const toolName: string = body.tools[0].name;
      if (toolName === "emit_verdict") return toolResponse("emit_verdict", VERDICT);

      const idx = wizardIdx++;
      if (idx === 0) {
        // Grumbel speaks BEFORE search settles, yet invents a citation.
        const take: WizardOutput = {
          ...TAKE_INPUT,
          citations: [{ title: "Hallucinated", url: "https://example.org/made-up", snippet: "nope" }],
        };
        // Resolve search right as Grumbel finishes so Lorekeeper & Ozzimandias receive realSources.
        resolveSearch(realSources);
        await Promise.resolve();
        return anthropicSseToolResponse("emit_wizard_take", take);
      }
      if (idx === 1) {
        // Lorekeeper cites both real sources (one with trailing slash normalized via new URL().href).
        const take: WizardOutput = {
          ...TAKE_INPUT,
          citations: [
            { title: "Real Doc", url: "https://example.org/", snippet: "grounded snippet" },
            { title: "Footnote Two", url: "https://example.org/two", snippet: "second snippet" },
          ],
        };
        return anthropicSseToolResponse("emit_wizard_take", take);
      }
      // Ozzimandias cites one real source AND one invented URL beside it.
      const take: WizardOutput = {
        ...TAKE_INPUT,
        citations: [
          { title: "Invented", url: "https://hallucinated.invalid/page", snippet: "fake" },
          { title: "Footnote Two", url: "https://example.org/two", snippet: "real" },
          { title: "Not a URL", url: "not-even-a-url", snippet: "bad" },
        ],
      };
      return anthropicSseToolResponse("emit_wizard_take", take);
    };

    const wizardFrames: Array<Extract<CouncilEvent, { event: "wizard" }>> = [];
    for await (const ev of convene({
      question: "honest sources?",
      apiKey: "x",
      wizards: roster,
      search: () => searchDeferred,
      fetchImpl,
    })) {
      if (ev.event === "wizard") wizardFrames.push(ev);
    }

    expect(wizardFrames).toHaveLength(3);
    // 1) Grumbel spoke before search returned -> citations field is omitted completely.
    expect("citations" in wizardFrames[0]!.data.take).toBe(false);
    // 2) Lorekeeper kept both real sources (including trailing-slash URL normalization).
    expect(wizardFrames[1]!.data.take.citations).toEqual([
      { title: "Real Doc", url: "https://example.org/", snippet: "grounded snippet" },
      { title: "Footnote Two", url: "https://example.org/two", snippet: "second snippet" },
    ]);
    // 3) Ozzimandias kept only the real source; invented & malformed addresses were dropped.
    expect(wizardFrames[2]!.data.take.citations).toEqual([
      { title: "Footnote Two", url: "https://example.org/two", snippet: "real" },
    ]);
  });
});

describe("convene detached deadline", () => {
  it("runs remaining wizards while enough detached time remains, then hands kept answers to the Clerk when time runs short", async () => {
    const roster = GUILD.slice(0, 3);
    const ac = new AbortController();
    let deadline: number | null = null;
    const seen: SeenCall[] = [];
    let wizardCalls = 0;

    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const toolName: string = body.tools[0].name;
      const userContent: string = body.messages[0]?.content ?? "";
      seen.push({ toolName, systemRaw: body.system, systemText: "", userContent });
      if (toolName === "emit_wizard_take") {
        wizardCalls += 1;
        if (wizardCalls === 1) {
          // Visitor disconnects right after wizard 1 with plenty of time for wizard 2 + verdict.
          deadline = Date.now() + 25_000;
        } else if (wizardCalls === 2) {
          // After wizard 2, less than minRemainingForWizardMs (15s) remains -> skip wizard 3, call Clerk.
          deadline = Date.now() + 10_000;
        }
        return anthropicSseToolResponse("emit_wizard_take", TAKE_INPUT);
      }
      return toolResponse("emit_verdict", VERDICT);
    }) as unknown as typeof fetch;

    const events: CouncilEvent[] = [];
    for await (const ev of convene({
      question: "detached?",
      apiKey: "x",
      wizards: roster,
      fetchImpl,
      detached: { deadlineAt: () => deadline, signal: ac.signal, minRemainingForWizardMs: 15_000 },
    })) {
      events.push(ev);
    }

    expect(seen.map((c) => c.toolName)).toEqual(["emit_wizard_take", "emit_wizard_take", "emit_verdict"]);
    expect(events.filter((e) => e.event === "wizard")).toHaveLength(2);
    const last = events[events.length - 1];
    expect(last?.event).toBe("verdict");
    if (last?.event === "verdict") expect(last.data.verdict.takeMarkdown).toBe("the verdict");
  });

  it("uses the existing nobody-answered ending without calling the Clerk when no wizard answered and detached time runs short", async () => {
    const roster = GUILD.slice(0, 2);
    const ac = new AbortController();
    let deadline: number | null = null;
    const seen: SeenCall[] = [];

    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const toolName: string = body.tools[0].name;
      seen.push({ toolName, systemRaw: body.system, systemText: "", userContent: "" });
      // Wizard 1 fails normally and leaves < 15s remaining.
      deadline = Date.now() + 10_000;
      return new Response("down", { status: 500 });
    }) as unknown as typeof fetch;

    const events: CouncilEvent[] = [];
    for await (const ev of convene({
      question: "nobody?",
      apiKey: "x",
      wizards: roster,
      fetchImpl,
      detached: { deadlineAt: () => deadline, signal: ac.signal, minRemainingForWizardMs: 15_000 },
    })) {
      events.push(ev);
    }

    expect(seen.map((c) => c.toolName)).toEqual(["emit_wizard_take"]);
    expect(events.filter((e) => e.event === "error")).toHaveLength(1);
    const last = events[events.length - 1];
    expect(last?.event).toBe("verdict");
    if (last?.event === "verdict") {
      expect(last.data.verdict.stance).toBe("unanswerable");
      expect(last.data.verdict.takeMarkdown).toMatch(/no wizard/i);
    }
  });

  it("stops without emitting an error turn or verdict when the detached signal aborts a hanging wizard", async () => {
    const roster = GUILD.slice(0, 2);
    const ac = new AbortController();
    let deadline: number | null = null;
    let calls = 0;

    const fetchImpl = ((_url: unknown, init?: RequestInit) => {
      calls += 1;
      if (calls === 1) {
        deadline = Date.now() + 25_000;
        return Promise.resolve(anthropicSseToolResponse("emit_wizard_take", TAKE_INPUT));
      }
      // Wizard 2 hangs until the detached signal fires.
      queueMicrotask(() => ac.abort());
      return new Promise<Response>(() => {
        init?.signal?.addEventListener("abort", () => {});
      });
    }) as unknown as typeof fetch;

    const events: CouncilEvent[] = [];
    for await (const ev of convene({
      question: "hang?",
      apiKey: "x",
      wizards: roster,
      fetchImpl,
      detached: { deadlineAt: () => deadline, signal: ac.signal },
    })) {
      events.push(ev);
    }

    expect(calls).toBe(2);
    expect(events.filter((e) => e.event === "wizard")).toHaveLength(1);
    expect(events.filter((e) => e.event === "error")).toHaveLength(0);
    expect(events.filter((e) => e.event === "verdict")).toHaveLength(0);
  });

  it("stops without emitting a synthetic verdict when the detached signal aborts a hanging Clerk call", async () => {
    const roster = GUILD.slice(0, 1);
    const ac = new AbortController();
    let deadline: number | null = null;

    const fetchImpl = ((_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const toolName: string = body.tools[0].name;
      if (toolName === "emit_wizard_take") {
        deadline = Date.now() + 10_000;
        return Promise.resolve(anthropicSseToolResponse("emit_wizard_take", TAKE_INPUT));
      }
      queueMicrotask(() => ac.abort());
      return new Promise<Response>(() => {});
    }) as unknown as typeof fetch;

    const events: CouncilEvent[] = [];
    for await (const ev of convene({
      question: "verdict hang?",
      apiKey: "x",
      wizards: roster,
      fetchImpl,
      detached: { deadlineAt: () => deadline, signal: ac.signal },
    })) {
      events.push(ev);
    }

    expect(events.filter((e) => e.event === "wizard")).toHaveLength(1);
    expect(events.filter((e) => e.event === "verdict")).toHaveLength(0);
  });

  it("stops without calling the model when the detached signal aborts while a usesSearch wizard waits on search", async () => {
    const roster = GUILD.filter((w) => w.id === "lorekeeper");
    const ac = new AbortController();
    const deadline = Date.now() + 25_000;
    let modelCalls = 0;

    const searchClient = () => {
      queueMicrotask(() => ac.abort());
      return new Promise<SearchResult[]>(() => {});
    };
    const fetchImpl = (async () => {
      modelCalls += 1;
      return anthropicSseToolResponse("emit_wizard_take", TAKE_INPUT);
    }) as unknown as typeof fetch;

    const events: CouncilEvent[] = [];
    for await (const ev of convene({
      question: "search hang?",
      apiKey: "x",
      wizards: roster,
      search: searchClient,
      fetchImpl,
      detached: { deadlineAt: () => deadline, signal: ac.signal },
    })) {
      events.push(ev);
    }

    expect(modelCalls).toBe(0);
    expect(events).toEqual([]);
  });
});
