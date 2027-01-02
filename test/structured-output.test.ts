import { describe, it, expect } from "vitest";
import { convene, type CouncilEvent } from "../src/council/orchestrator";
import { GUILD } from "../src/personas/generated/guild";
import type { WizardOutput } from "../src/db/generated/WizardOutput";
import { anthropicSseToolResponse } from "./helpers/anthropic-sse";

const VALID_TAKE: WizardOutput = {
  stance: "supports",
  takeMarkdown: "Ship it.",
  oneLineSummary: "Just ship.",
  confidence: 0.7,
  keyClaims: ["A", "B"],
  citations: [],
};

const VALID_TAKE_RESPONSE = {
  content: [{ type: "tool_use", name: "emit_wizard_take", input: VALID_TAKE }],
};

const VALID_VERDICT_RESPONSE = {
  content: [{
    type: "tool_use",
    name: "emit_verdict",
    input: {
      stance: "yes",
      confidence: 0.5,
      takeMarkdown: "yes.",
      dissents: [],
      evidenceQuality: "thin",
    },
  }],
};

const INVALID_RESPONSE = { content: [{ type: "text", text: "no tool call" }] };

function r(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  }) as unknown as Response;
}

function respond(body: { stream?: boolean; tools: Array<{ name: string }> }, valid: boolean): Response {
  const toolName = body.tools[0]!.name;
  if (body.stream) {
    return valid
      ? anthropicSseToolResponse(toolName, VALID_TAKE)
      : anthropicSseToolResponse(toolName, null, { omitToolUse: true });
  }
  return r(valid ? (toolName === "emit_wizard_take" ? VALID_TAKE_RESPONSE : VALID_VERDICT_RESPONSE) : INVALID_RESPONSE);
}

describe("structured outputs — retry/fallback contract", () => {
  it("wizard malformed → retries once → succeeds → emits wizard event with take", async () => {
    let wizardCalls = 0;
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(((init?.body ?? "{}") as string));
      const toolName = body.tools[0].name as string;
      if (toolName === "emit_wizard_take") {
        wizardCalls += 1;
        return respond(body, wizardCalls !== 1);
      }
      return respond(body, true);
    };

    const events: CouncilEvent[] = [];
    for await (const e of convene({
      question: "q?",
      apiKey: "test-key",
      fetchImpl,
      wizards: GUILD.slice(0, 1),
    })) {
      events.push(e);
    }

    expect(events.length).toBeGreaterThanOrEqual(2);  // 1 wizard + 1 verdict
    const wizardEv = events.find((e) => e.event === "wizard");
    expect(wizardEv?.event).toBe("wizard");
    if (wizardEv?.event === "wizard") {
      expect(wizardEv.data.take.takeMarkdown).toBe("Ship it.");
    }
    expect(wizardCalls).toBe(2);  // first failed, retry succeeded
  });

  it("wizard malformed twice → emits error event (no take)", async () => {
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(((init?.body ?? "{}") as string));
      const toolName = body.tools[0].name as string;
      if (toolName === "emit_wizard_take") return respond(body, false);
      return respond(body, true);
    };

    const events: CouncilEvent[] = [];
    for await (const e of convene({
      question: "q?",
      apiKey: "test-key",
      fetchImpl,
      wizards: GUILD.slice(0, 1),
    })) {
      events.push(e);
    }

    const errEv = events.find((e) => e.event === "error");
    expect(errEv?.event).toBe("error");
    if (errEv?.event === "error") {
      expect(errEv.data.reason).toBeTruthy();
      expect(errEv.data.wizardId).toBe(GUILD[0]!.id);
    }
    // No wizard event emitted (only error)
    expect(events.find((e) => e.event === "wizard")).toBeUndefined();
  });

  it("verdict malformed twice → falls back to {unanswerable, confidence:0}", async () => {
    let verdictCalls = 0;
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(((init?.body ?? "{}") as string));
      const toolName = body.tools[0].name as string;
      if (toolName === "emit_wizard_take") return respond(body, true);
      verdictCalls += 1;
      return respond(body, false);  // every verdict call fails
    };

    const events: CouncilEvent[] = [];
    for await (const e of convene({
      question: "q?",
      apiKey: "test-key",
      fetchImpl,
      wizards: GUILD.slice(0, 1),
    })) {
      events.push(e);
    }

    const verdictEv = events.find((e) => e.event === "verdict");
    expect(verdictEv?.event).toBe("verdict");
    if (verdictEv?.event === "verdict") {
      expect(verdictEv.data.verdict.stance).toBe("unanswerable");
      expect(verdictEv.data.verdict.confidence).toBe(0);
      expect(verdictEv.data.verdict.evidenceQuality).toBe("none");
    }
    expect(verdictCalls).toBe(2);  // initial + 1 retry
  });
});

describe("structured outputs — model and token budget come from the metadata", () => {
  // metaobjects/toolcalls/*.yaml declare @model and @maxTokens on each template.toolcall;
  // the generated wrappers pass them to the HTTP client, which holds no default of its own.
  it("every tool call sends the toolcall's declared model and max_tokens", async () => {
    const sent: Array<{ tool: string; model: unknown; maxTokens: unknown }> = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(((init?.body ?? "{}") as string));
      const tool = body.tools[0].name as string;
      sent.push({ tool, model: body.model, maxTokens: body.max_tokens });
      return respond(body, true);
    };
    for await (const _e of convene({
      question: "q?",
      apiKey: "test-key",
      fetchImpl,
      wizards: GUILD.slice(0, 1),
    })) { /* drain */ }
    expect(sent.map((s) => s.tool)).toEqual(["emit_wizard_take", "emit_verdict"]);
    for (const s of sent) {
      expect(s.model).toBe("claude-sonnet-4-6");
      expect(s.maxTokens).toBe(1024);
    }
  });
});
