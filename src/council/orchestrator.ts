import type { SystemBlock } from "../llm/anthropic";
import type { SearchResult } from "../llm/web-search";
import type { CouncilBudget } from "../spend/meter";
import { DETACHED_WIZARD_MIN_REMAINING_MS } from "../config/council-limits";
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

/**
 * Optional deadline policy active only after the visitor disconnects.
 * While the visitor stays connected, `deadlineAt()` returns `null` and nothing
 * changes from normal execution.
 */
export interface DetachedDeadline {
  /** Epoch-ms end time counted from when the visitor left, or `null` while still connected. */
  deadlineAt(): number | null;
  /** Aborted when `deadlineAt()` is reached so any in-flight call stops before the runtime kills the Worker. */
  signal: AbortSignal;
  /** Minimum remaining ms before `deadlineAt()` required to start another wizard; defaults to DETACHED_WIZARD_MIN_REMAINING_MS. */
  minRemainingForWizardMs?: number;
}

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
  /** Optional detached-run deadline active once the visitor has disconnected. */
  detached?: DetachedDeadline;
  /** Test seam — forwarded to the LLM client. */
  fetchImpl?: typeof fetch;
  /** Test seam — per-chunk idle timeout forwarded to streaming wizard calls. */
  chunkTimeoutMs?: number;
}

export async function* convene(params: ConveneParams): AsyncGenerator<CouncilEvent> {
  const { question, search, apiKey, fetchImpl, budget, chunkTimeoutMs, detached } = params;
  const onUsage = budget && budget.onUsage.bind(budget);
  const signal = detached?.signal;
  const minForWizardMs = detached?.minRemainingForWizardMs ?? DETACHED_WIZARD_MIN_REMAINING_MS;
  const remainingDetachedMs = (): number | null => {
    if (!detached) return null;
    if (detached.signal.aborted) return 0;
    const end = detached.deadlineAt();
    return end === null ? null : end - Date.now();
  };
  const isDetachedExpired = (): boolean => {
    const rem = remainingDetachedMs();
    return rem !== null && rem <= 0;
  };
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
    const remBeforeWizard = remainingDetachedMs();
    if (remBeforeWizard !== null) {
      if (remBeforeWizard <= 0) return;
      if (remBeforeWizard < minForWizardMs) break;
    }
    if (budget && !(await budget.mayCall("wizard"))) {
      outOfBudget = true;
      break;
    }
    const remAfterBudget = remainingDetachedMs();
    if (remAfterBudget !== null) {
      if (remAfterBudget <= 0) return;
      if (remAfterBudget < minForWizardMs) break;
    }
    const name = fullName(wizard);
    let wizardSources: readonly SearchResult[];
    if (wizard.usesSearch && searchPromise) {
      wizardSources = await raceAbort(searchPromise, signal, []);
      const remAfterSearch = remainingDetachedMs();
      if (remAfterSearch !== null) {
        if (remAfterSearch <= 0) return;
        if (remAfterSearch < minForWizardMs) break;
      }
    } else {
      wizardSources = settledSources ?? [];
    }
    try {
      // Wrap the per-wizard system prompt as a cache_control: ephemeral block.
      // Anthropic caches by exact byte-equal content with a 5-min TTL; Claude 5.6
      // models cache from 512 tokens (each wizard's tool + system prefix is ~1.3k
      // tokens) and bill cache reads at 0.05× base input. See docs/adr/0008-cost-defenses.md.
      const wizardSystem: SystemBlock[] = [
        { type: "text", text: buildWizardSystem(wizard, wizards), cache_control: { type: "ephemeral" } },
      ];

      let take: WizardOutput | null = null;
      for await (const step of streamEmitWizardTake({
        apiKey,
        fetchImpl,
        onUsage,
        ...(signal ? { signal } : {}),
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
      // If our detached deadline stopped this call, end the council immediately
      // without emitting an error turn or verdict; its worst-case cost is booked.
      if (isDetachedExpired()) return;
      yield {
        event: COUNCIL_EVENTS.error,
        data: { wizardId: wizard.id, wizardName: name, reason: `${wizard.name} is lost in thought and does not answer.` },
      };
    }
  }

  // Detached deadline already reached: close as interrupted with kept answers.
  if (isDetachedExpired()) return;

  // A limit was reached, or the site was closed, mid-council: end it cleanly, without paying for a verdict.
  if (outOfBudget || (prior.length > 0 && budget && !(await budget.mayCall("verdict")))) {
    if (isDetachedExpired()) return;
    yield {
      event: COUNCIL_EVENTS.verdict,
      data: { verdict: unanswerableVerdict(
        "The Guild had to close before it could finish. Any takes already given are above. Please return tomorrow.",
      ) },
    };
    return;
  }

  if (isDetachedExpired()) return;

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
    const verdict = await callEmitVerdict({
      apiKey,
      fetchImpl,
      onUsage,
      ...(signal ? { signal } : {}),
      system: vSys,
      messages: vMsgs,
    });
    yield { event: COUNCIL_EVENTS.verdict, data: { verdict } };
  } catch {
    // If our detached deadline stopped the verdict call, end cleanly as
    // interrupted without fabricating a verdict; its worst-case cost is booked.
    if (isDetachedExpired()) return;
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

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined, fallback: T): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(fallback);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => resolve(fallback);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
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
