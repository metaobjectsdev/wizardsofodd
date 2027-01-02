import type { SystemBlock } from "../llm/anthropic";
import type { SearchResult } from "../llm/web-search";
import type { CouncilBudget } from "../spend/meter";
import { GUILD } from "../personas/generated/guild";
import type { Wizard } from "../db/generated/Wizard";
import { EvidenceGradeEnum, GuildVerdictEnum } from "../db/generated/enums";
import type { VerdictOutput } from "../db/generated/VerdictOutput";
import { WizardOutput } from "../db/generated/WizardOutput";
import {
  buildWizardSystem,
  buildWizardMessages,
  buildVerdictSystem,
  buildVerdictMessages,
  fullName,
  type PriorTurn,
} from "./prompts";
import { streamEmitWizardTake, callEmitVerdict } from "../llm/generated/toolcalls";
import { COUNCIL_EVENTS, type CouncilFrameOf } from "../web/generated/council-frames";

/**
 * What convene() yields: the council's own stream frames (the generated union
 * from metaobjects/sse-frames/), so the Worker forwards them to the wire as-is.
 * The Worker adds the `council` frame before and the `done` frame after.
 */
export type CouncilEvent = CouncilFrameOf<"wizard" | "wizard_delta" | "error" | "verdict">;

/** Optional per-question search. Should never throw — return [] on failure. */
export type SearchFn = (query: string) => Promise<SearchResult[]>;

export interface ConveneParams {
  question: string;
  /** Anthropic API key forwarded to the generated toolcall wrappers. */
  apiKey: string;
  /**
   * The wizards at the table, in speaking order. Defaults to the whole GUILD;
   * the Worker passes the visitor's choice, tests pass a few.
   */
  wizards?: readonly Wizard[];
  /**
   * Optional. When provided, the orchestrator starts ONE background search for
   * the question. Wizards marked `usesSearch: true` wait for it before speaking;
   * all other wizards start immediately and receive the sources once settled.
   */
  search?: SearchFn;
  /** When provided, is asked before every LLM call and told what each one cost. */
  budget?: CouncilBudget;
  /** Test seam — forwarded to the LLM client. */
  fetchImpl?: typeof fetch;
  /** Test seam — per-chunk idle timeout forwarded to streaming wizard calls. */
  chunkTimeoutMs?: number;
}

export async function* convene(params: ConveneParams): AsyncGenerator<CouncilEvent> {
  const { question, search, apiKey, fetchImpl, budget, chunkTimeoutMs } = params;
  const onUsage = budget && budget.onUsage.bind(budget);
  let outOfBudget = false;
  const wizards = params.wizards ?? GUILD;
  const prior: PriorTurn[] = [];

  // Start ONE search in the background so non-search wizards can begin
  // immediately without waiting for network search latency. Any wizard whose
  // own data sets `usesSearch: true` (The Lorekeeper) awaits this promise
  // before speaking; other wizards receive the sources automatically once it
  // settles. Defensive catch — SearchFn should never throw, and never causes
  // an unhandled rejection if it does.
  let settledSources: readonly SearchResult[] | null = null;
  const searchPromise: Promise<readonly SearchResult[]> | null = search
    ? Promise.resolve()
        .then(() => search(question))
        .then(
          (res) => (settledSources = res),
          () => (settledSources = []),
        )
    : null;

  for (const wizard of wizards) {
    if (budget && !(await budget.mayCall())) {
      outOfBudget = true;
      break;
    }
    const name = fullName(wizard);
    const wizardSources: readonly SearchResult[] =
      wizard.usesSearch && searchPromise ? await searchPromise : (settledSources ?? []);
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
        { type: "text", text: buildWizardSystem(wizard, wizards), cache_control: { type: "ephemeral" } },
      ];

      let take: WizardOutput | null = null;
      for await (const step of streamEmitWizardTake({
        apiKey,
        fetchImpl,
        onUsage,
        ...(chunkTimeoutMs !== undefined ? { chunkTimeoutMs } : {}),
        system: wizardSystem,
        messages: buildWizardMessages(question, prior, wizardSources),
        streamField: WizardOutput.takeMarkdown.name,
      })) {
        if (step.type === "delta") {
          yield {
            event: COUNCIL_EVENTS.wizard_delta,
            data: { wizardId: wizard.id, wizardName: name, delta: step.delta },
          };
        } else {
          take = step.value;
        }
      }
      if (take === null) {
        throw new Error("streamEmitWizardTake finished without a validated result");
      }
      // Honest sources: keep only citations whose URL was actually given in
      // this wizard's own wizardSources (compared via normalized URL href).
      const cleanTake = filterHonestCitations(take, wizardSources);
      // Only a validated finished reply is kept in `prior` and emitted as `wizard`.
      prior.push({ persona: wizard, take: cleanTake });
      yield { event: COUNCIL_EVENTS.wizard, data: { wizardId: wizard.id, wizardName: name, take: cleanTake } };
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

  const vSys = buildVerdictSystem(wizards);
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

function canonicalUrl(raw: string): string | null {
  try {
    return new URL(raw).href;
  } catch {
    return null;
  }
}

/**
 * Keep only citations whose URL matches one of the sources actually supplied
 * to this wizard's own call (compared via `new URL(x).href`). When none
 * remain, omit the `citations` property altogether.
 */
function filterHonestCitations(
  take: WizardOutput,
  givenSources: readonly SearchResult[],
): WizardOutput {
  if (!take.citations || take.citations.length === 0) {
    if (take.citations === undefined) return take;
    const { citations: _removed, ...rest } = take;
    return rest;
  }
  const allowed = new Set<string>();
  for (const s of givenSources) {
    const href = canonicalUrl(s.url);
    if (href !== null) allowed.add(href);
  }
  const kept = take.citations.filter((c) => {
    const href = canonicalUrl(c.url);
    return href !== null && allowed.has(href);
  });
  if (kept.length === 0) {
    const { citations: _removed, ...rest } = take;
    return rest;
  }
  return { ...take, citations: kept };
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
