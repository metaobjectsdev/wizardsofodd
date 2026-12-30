import { describe, it, expect } from "vitest";
import type { Wizard } from "../src/db/generated/Wizard";
import {
  buildWizardSystem,
  buildWizardMessages,
  buildVerdictSystem,
  buildVerdictMessages,
  type PriorTurn,
} from "../src/council/prompts";
import type { SearchResult } from "../src/llm/web-search";

// Made-up wizards, not the real ones: what a real wizard says is written once, in
// data/wizards/<id>.yaml. These snapshots pin the words around it.
const wizard = (id: string, name: string, title: string, more: Partial<Wizard> = {}): Wizard => ({
  id, name, title,
  technique: `${id}-technique`,
  techniqueBlurb: "blurb",
  bickersWith: [],
  usesSearch: false,
  defaultEnabled: true,
  mastery: `the mastery of ${name}.`,
  quirk: `the "quirk" of ${name} & co.`,
  voice: `the voice of ${name}.`,
  method: `The method of ${name}.`,
  refusal: `The refusal of ${name}.`,
  thinkingLine: "is thinking…",
  portrait: `a portrait of ${name}.`,
  ...more,
});
const ALMA = wizard("alma", "Alma", "the First", { bickersWith: ["bo", "cyd"] });
const BO = wizard("bo", "Bo", "of the Middle", { closing: "Hand in your answer as Bo would." });
const CYD = wizard("cyd", "Cyd", "the Last", { bickersWith: ["alma"] });
const TABLE = [ALMA, BO, CYD];

const FIXED_QUESTION = "Should I quit my job to start a wizarding consultancy?";

const FIXED_PRIOR: PriorTurn[] = [
  {
    persona: ALMA,
    take: {
      stance: "supports",
      takeMarkdown:
        "Don't overthink it — pick the option that gets you shipping by Tuesday and learn from the consequences.",
      oneLineSummary: "Ship to learn.",
      confidence: 0.7,
      keyClaims: ["Tight feedback loops beat planning.", "Action surfaces the real constraints."],
    },
  },
  {
    persona: BO,
    take: {
      stance: "complicates",
      takeMarkdown:
        "The Bureau of Labor Statistics says new consultancies have a 5-year survival rate of 50%. Caveats apply.",
      oneLineSummary: "5-yr survival ~ 50%.",
      confidence: 0.6,
      keyClaims: ["BLS data exists.", "Survivor bias applies."],
    },
  },
];

const FIXED_SOURCES: SearchResult[] = [
  {
    title: "BLS small business survival",
    url: "https://example.com/a",
    // >300 chars on purpose: locks the buildWizardMessages truncation
    // behaviour (sources[].snippet is cut at 300 chars in the projection
    // layer).
    content: "Half of new firms last 5 years. " + "x".repeat(400),
  },
  { title: "Indie hacker income survey 2025", url: "https://example.com/b", content: "Median: $42k year one." },
];

describe("prompt snapshots", () => {
  for (const w of TABLE) {
    it(`buildWizardSystem(${w.id}) is byte-stable`, () => {
      expect(buildWizardSystem(w, TABLE)).toMatchSnapshot();
    });
  }

  it("buildWizardMessages is byte-stable for the first speaker, later speakers and with sources", () => {
    expect(buildWizardMessages(FIXED_QUESTION, [])).toMatchSnapshot();
    expect(buildWizardMessages(FIXED_QUESTION, FIXED_PRIOR)).toMatchSnapshot();
    expect(buildWizardMessages(FIXED_QUESTION, FIXED_PRIOR, FIXED_SOURCES)).toMatchSnapshot();
  });

  it("buildVerdictSystem is byte-stable", () => {
    expect(buildVerdictSystem(TABLE)).toMatchSnapshot();
  });

  it("buildVerdictMessages is byte-stable for fixed inputs", () => {
    const msgs = buildVerdictMessages(FIXED_QUESTION, [
      ...FIXED_PRIOR,
      {
        persona: CYD,
        take: {
          stance: "reframes",
          takeMarkdown: "Map the consequence tree out three moves.",
          oneLineSummary: "Look three moves ahead.",
          confidence: 0.55,
          keyClaims: ["Branching scenarios reveal hidden cost."],
        },
      },
      {
        persona: ALMA,
        take: {
          stance: "supports",
          takeMarkdown: "Expected value: leaning yes if your runway is ≥ 9 months.",
          oneLineSummary: "Yes if runway >= 9mo.",
          confidence: 0.65,
          keyClaims: ["Runway is the binding constraint."],
        },
      },
      {
        persona: BO,
        take: {
          stance: "complicates",
          takeMarkdown: "What does the answer cost if you're wrong?",
          oneLineSummary: "Price the wrong answer.",
          confidence: 0.5,
          keyClaims: ["Downside framing changes the calculus."],
        },
      },
    ]);
    expect(msgs).toMatchSnapshot();
  });
});
