import type { SystemBlock } from "../llm/anthropic";
import type { SearchResult } from "../llm/web-search";
import type { CouncilBudget } from "../spend/meter";
import { WIZARD_REGISTRY } from "../personas/generated/registry";
import { templateProvider } from "../render/generated/templates";
import { EvidenceGradeEnum, GuildVerdictEnum } from "../db/generated/enums";
import type { VerdictOutput } from "../db/generated/VerdictOutput";
import {
  buildWizardSystem,
  buildWizardUserPayload,
  buildVerdictSystem,
  buildVerdictMessages,
  fullName,
  type PriorTurn,
} from "./prompts";
import { callEmitWizardTake, callEmitVerdict } from "../llm/generated/toolcalls";
import { COUNCIL_EVENTS, type CouncilFrameOf } from "../web/generated/council-frames";

/**
 * What convene() yields: the council's own stream frames (the generated union
 * from metaobjects/sse-frames/), so the Worker forwards them to the wire as-is.
 * The Worker adds the `council` frame before and the `done` frame after.
 */
export type CouncilEvent = CouncilFrameOf<"wizard" | "error" | "verdict">;

/** Optional per-question search. Should never throw — return [] on failure. */
export type SearchFn = (query: string) => Promise<SearchResult[]>;

export interface ConveneParams {
  question: string;
  /** Anthropic API key forwarded to `completeStructured`. */
  apiKey: string;
  /**
   * Optional registry override. Defaults to the codegen'd WIZARD_REGISTRY.
   * Tests inject subset registries (e.g. filtered by wizard id) to exercise
   * partial-council scenarios without forking the production roster.
   */
  registry?: typeof WIZARD_REGISTRY;
  /** Optional. When provided, the orchestrator pre-fetches sources ONCE and shares them with ALL wizards. */
  search?: SearchFn;
  /** When provided, is asked before every LLM call and told what each one cost. */
  budget?: CouncilBudget;
  /** Test seam — forwarded to `completeStructured`. */
  fetchImpl?: typeof fetch;
}

export async function* convene(params: ConveneParams): AsyncGenerator<CouncilEvent> {
  const { question, search, apiKey, fetchImpl, budget } = params;
  const onUsage = budget && budget.onUsage.bind(budget);
  let outOfBudget = false;
  const registry = params.registry ?? WIZARD_REGISTRY;
  const all = registry.map((e) => e.wizard);
  const prior: PriorTurn[] = [];

  // Run search ONCE before the loop; share the same results with every wizard.
  // Cost-efficient: one network call, all wizards benefit. Lorekeeper's persona
  // instructions mandate citing; others may cite if their technique benefits.
  // Defensive try/catch — SearchFn should never throw, but if it does, the council
  // still proceeds with empty sources rather than failing outright.
  let sources: readonly SearchResult[] = [];
  if (search) {
    try {
      sources = await search(question);
    } catch {
      sources = [];
    }
  }

  for (const entry of registry) {
    if (budget && !(await budget.mayCall())) {
      outOfBudget = true;
      break;
    }
    const wizard = entry.wizard;
    const name = fullName(wizard);
    try {
      // Wrap the per-wizard system prompt as a cache_control: ephemeral block.
      // Anthropic caches by exact byte-equal content with a 5-min TTL — so within
      // any reasonable burst of traffic, every wizard prompt after the first hits
      // cache at ~10× discount.
      //
      // NOTE (2026-05-25): the current per-wizard prompts measure ~330-420 tokens,
      // BELOW Anthropic's 1024-token minimum for cacheable system blocks on Sonnet.
      // The annotation is silently ignored today; the infrastructure is in place
      // so when prompts grow (Phase B template prompts, additional Guild lore)
      // caching activates automatically. See docs/adr/0008-cost-defenses.md.
      const wizardSystem: SystemBlock[] = [
        { type: "text", text: buildWizardSystem(wizard, all), cache_control: { type: "ephemeral" } },
      ];

      // Build the user prompt via THIS wizard's renderUser handle (from the
      // registry entry). Today all wizard user templates are byte-identical, so
      // any handle would produce the same string — but routing through the
      // entry's own renderer is the architecturally honest path: adding a
      // wizard with a divergent user template requires zero orchestrator changes.
      // The payload comes from the same builder buildWizardMessages uses, so the
      // byte-stability snapshot covers what production sends.
      const userContent = entry.renderUser(buildWizardUserPayload(question, prior, sources), templateProvider).trimEnd();

      const take = await callEmitWizardTake({
        apiKey, fetchImpl, onUsage, system: wizardSystem, messages: [{ role: "user", content: userContent }],
      });
      prior.push({ persona: wizard, take });
      yield { event: COUNCIL_EVENTS.wizard, data: { wizardId: wizard.id, wizardName: name, take } };
    } catch {
      yield {
        event: COUNCIL_EVENTS.error,
        data: { wizardId: wizard.id, wizardName: name, reason: `${wizard.name} is lost in thought and does not answer.` },
      };
    }
  }

  // A limit was reached, or the site was closed, mid-council: end it cleanly, without paying for a verdict.
  if (outOfBudget || (prior.length > 0 && budget && !(await budget.mayCall()))) {
    yield {
      event: COUNCIL_EVENTS.verdict,
      data: { verdict: unanswerableVerdict(
        "The Guild had to close before it could finish. Any takes already given are above. Please return tomorrow.",
      ) },
    };
    return;
  }

  // No wizard produced a take (e.g. the only selected wizard failed, or all of
  // them did). There is nothing for the Clerk to synthesize — calling it would
  // feed an empty take-list and invite a fabricated verdict. Emit an honest
  // "nobody answered" verdict instead, skipping the LLM round-trip.
  if (prior.length === 0) {
    yield {
      event: COUNCIL_EVENTS.verdict,
      data: { verdict: unanswerableVerdict(
        "No wizard was able to answer this time, so the Guild has no verdict to offer. Please try again in a moment.",
      ) },
    };
    return;
  }

  const vSys = buildVerdictSystem(all);
  const vMsgs = buildVerdictMessages(question, prior);
  try {
    const verdict = await callEmitVerdict({ apiKey, fetchImpl, onUsage, system: vSys, messages: vMsgs });
    yield { event: COUNCIL_EVENTS.verdict, data: { verdict } };
  } catch {
    // A malformed verdict is absorbed by emitVerdict's canned fallback inside
    // the wrapper, so anything reaching here is a transport/API failure (rate
    // limit, overload). Surface that honestly instead of crashing the SSE
    // stream — and worded distinctly from the fallback's "could not converge"
    // deliberation outcome, since the wizards' takes above are still valid.
    yield {
      event: COUNCIL_EVENTS.verdict,
      data: { verdict: unanswerableVerdict(
        "The wizards' takes are above, but the Guild hit a temporary problem before it could synthesize a verdict. Please try again in a moment.",
      ) },
    };
  }
}

/** Synthetic "no verdict" result for a council that could not reach one. */
function unanswerableVerdict(takeMarkdown: string): VerdictOutput {
  return {
    stance: GuildVerdictEnum.enum.unanswerable,
    confidence: 0,
    takeMarkdown,
    dissents: [],
    evidenceQuality: EvidenceGradeEnum.enum.none,
    agreements: [],
    splits: [],
    verifyNote: "",
  };
}

// Follow-up rounds (clarify) were removed with the follow-up feature; convene
// is the single round-0 council flow.
