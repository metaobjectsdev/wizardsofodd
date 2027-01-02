import { useCallback, useEffect, useReducer, useRef } from "react";
import { parseSseStream, SseIdleTimeoutError } from "../lib/sse-parser";

import type { VerdictOutput } from "../../db/generated/VerdictOutput";
import type { CouncilRequest } from "../../db/generated/CouncilRequest";
import type { WizardFramePayload } from "../../db/generated/WizardFramePayload";
import type { ErrorFramePayload } from "../../db/generated/ErrorFramePayload";
import type { SharedCouncil } from "../../db/generated/SharedCouncil";
import type { Kind, SharedTurn } from "../../db/generated/SharedTurn";
import { CouncilStatusValues, type CouncilStatus } from "../../db/generated/enums";
import { COUNCIL_EVENTS, toCouncilFrame, type CouncilFrame } from "../generated/council-frames";

// Plain value tables checked by TypeScript against the generated model types,
// keeping Zod schemas out of the browser bundle while failing tsc on enum drift.
const COUNCIL_STATUS = {
  pending: "pending",
  partial: "partial",
  complete: "complete",
  error: "error",
} as const satisfies Record<CouncilStatus, CouncilStatus>;

const COUNCIL_STATUS_SET: ReadonlySet<string> = new Set(CouncilStatusValues);

const TURN_KIND = {
  wizard: "wizard",
  error: "error",
} as const satisfies Record<Kind, Kind>;

// SSE event payload shapes — sourced directly from the codegen'd types so the
// hook, the SSR share-page renderer, and the DB queries all speak the same shape.
export type Verdict = VerdictOutput;

/** How long (ms) the client waits with zero incoming bytes before checking the saved council. */
export const SSE_IDLE_TIMEOUT_MS = 20_000;

/** How often (ms) the client re-checks the saved council while it is still unfinished on the server. */
export const RECOVERY_POLL_INTERVAL_MS = 5_000;

/** Maximum total time (ms) the client keeps checking an unfinished saved council before stopping with a link. */
export const RECOVERY_MAX_WAIT_MS = 60_000;

/** One council turn as the UI renders it: a `wizard` or `error` frame's payload, tagged by its frame's event. */
export type WizardTurn =
  | ({ kind: typeof COUNCIL_EVENTS.wizard } & WizardFramePayload)
  | ({ kind: typeof COUNCIL_EVENTS.error } & ErrorFramePayload);

/** Live unvalidated words currently arriving for one wizard. Cleared as soon as the turn finishes, fails, or the stream ends. */
export interface StreamingDraft {
  wizardId: string;
  wizardName: string;
  text: string;
}

/** The stream's UI state. Not a model enum: it tracks the request, not the council. */
export const STREAM_STATUS = {
  idle: "idle",
  streaming: "streaming",
  complete: "complete",
  error: "error",
} as const;
export type StreamStatus = (typeof STREAM_STATUS)[keyof typeof STREAM_STATUS];

export interface StreamState {
  status: StreamStatus;
  slug: string | null;
  wizardTurns: WizardTurn[];
  draft: StreamingDraft | null;
  /** True while polling GET /c/:slug.json after a broken or silent stream to pick up the saved verdict. */
  recovering: boolean;
  verdict: Verdict | null;
  errorMessage: string | null;
}

export const initialState: StreamState = {
  status: STREAM_STATUS.idle,
  slug: null,
  wizardTurns: [],
  draft: null,
  recovering: false,
  verdict: null,
  errorMessage: null,
};

export type StreamAction =
  | { type: "frame"; frame: CouncilFrame }
  | { type: "recovering"; wizardTurns?: WizardTurn[] }
  | { type: "recovered"; wizardTurns: WizardTurn[]; verdict: Verdict }
  | { type: "streamError"; message: string; wizardTurns?: WizardTurn[] }
  | { type: "reset" };

export function reducer(state: StreamState, action: StreamAction): StreamState {
  if (action.type === "reset") return initialState;
  if (action.type === "recovering") {
    return {
      ...state,
      draft: null,
      recovering: true,
      ...(action.wizardTurns ? { wizardTurns: action.wizardTurns } : {}),
    };
  }
  if (action.type === "recovered") {
    return {
      ...state,
      status: STREAM_STATUS.complete,
      draft: null,
      recovering: false,
      wizardTurns: action.wizardTurns,
      verdict: action.verdict,
      errorMessage: null,
    };
  }
  if (action.type === "streamError") {
    return {
      ...state,
      status: STREAM_STATUS.error,
      draft: null,
      recovering: false,
      ...(action.wizardTurns ? { wizardTurns: action.wizardTurns } : {}),
      errorMessage: action.message,
    };
  }
  // action.type === "frame" — TS narrows action.frame to CouncilFrame, and
  // the switch on frame.event narrows action.frame.data per-arm.
  const frame = action.frame;
  switch (frame.event) {
    case COUNCIL_EVENTS.council:
      return { ...state, status: STREAM_STATUS.streaming, slug: frame.data.id, draft: null, recovering: false };
    case COUNCIL_EVENTS.wizard_delta: {
      if (state.slug === null) return state;
      const { wizardId, wizardName, delta } = frame.data;
      if (state.draft && state.draft.wizardId === wizardId) {
        return {
          ...state,
          draft: { ...state.draft, text: state.draft.text + delta },
        };
      }
      return {
        ...state,
        draft: { wizardId, wizardName, text: delta },
      };
    }
    case COUNCIL_EVENTS.wizard: {
      if (state.slug === null) return state;
      return {
        ...state,
        draft: null,
        wizardTurns: [...state.wizardTurns, { kind: frame.event, ...frame.data }],
      };
    }
    case COUNCIL_EVENTS.error: {
      if (state.slug === null) return state;
      return {
        ...state,
        draft: null,
        wizardTurns: [...state.wizardTurns, { kind: frame.event, ...frame.data }],
      };
    }
    case COUNCIL_EVENTS.verdict: {
      if (state.slug === null) return state;
      return { ...state, draft: null, verdict: frame.data.verdict };
    }
    case COUNCIL_EVENTS.done:
      return { ...state, status: STREAM_STATUS.complete, draft: null, recovering: false };
    default: {
      // Exhaustiveness check — if a new event is added to the codegen'd union
      // without a reducer case, TS flags this branch.
      const _exhaustive: never = frame;
      void _exhaustive;
      return state;
    }
  }
}

// The API refuses a question (400 bad input, 429 Turnstile or rate limit) with
// JSON `{ "error": "<message for the visitor>" }`; show that message as is.
// Anything else (no body, not JSON, a 5xx page) keeps the generic HTTP status.
export async function refusalMessage(res: Response): Promise<string> {
  const fallback = `The tower went dark: Council failed: HTTP ${res.status}`;
  try {
    const body: unknown = await res.json();
    if (typeof body === "object" && body !== null && "error" in body) {
      const { error } = body;
      if (typeof error === "string" && error.trim() !== "") return error;
    }
  } catch {
    // not JSON
  }
  return fallback;
}

interface SharedCouncilResponse {
  council?: Partial<SharedCouncil> & Record<string, unknown>;
  turns?: Array<Partial<SharedTurn> & Record<string, unknown>>;
}

function toSavedWizardTurn(t: Partial<SharedTurn> & Record<string, unknown>): WizardTurn | null {
  if (typeof t.wizardId !== "string" || typeof t.wizardName !== "string" || typeof t.takeMarkdown !== "string") {
    return null;
  }
  if (t.kind === TURN_KIND.error) {
    return {
      kind: COUNCIL_EVENTS.error,
      wizardId: t.wizardId,
      wizardName: t.wizardName,
      reason: t.takeMarkdown,
    };
  }
  if (
    t.kind === TURN_KIND.wizard &&
    typeof t.stance === "string" &&
    typeof t.oneLineSummary === "string" &&
    typeof t.confidence === "number"
  ) {
    return {
      kind: COUNCIL_EVENTS.wizard,
      wizardId: t.wizardId,
      wizardName: t.wizardName,
      take: {
        stance: t.stance as WizardFramePayload["take"]["stance"],
        takeMarkdown: t.takeMarkdown,
        oneLineSummary: t.oneLineSummary,
        confidence: t.confidence,
        keyClaims: Array.isArray(t.keyClaims) ? (t.keyClaims as string[]) : [],
        ...(Array.isArray(t.citations) ? { citations: t.citations as WizardFramePayload["take"]["citations"] } : {}),
      },
    };
  }
  return null;
}

function toSavedVerdict(c: Partial<SharedCouncil> & Record<string, unknown>): Verdict | null {
  if (
    c.status !== COUNCIL_STATUS.complete ||
    typeof c.verdictStance !== "string" ||
    typeof c.verdictConfidence !== "number" ||
    typeof c.verdictMarkdown !== "string" ||
    typeof c.verdictEvidenceQuality !== "string"
  ) {
    return null;
  }
  return {
    stance: c.verdictStance as Verdict["stance"],
    confidence: c.verdictConfidence,
    takeMarkdown: c.verdictMarkdown,
    dissents: Array.isArray(c.dissents) ? (c.dissents as Verdict["dissents"]) : [],
    evidenceQuality: c.verdictEvidenceQuality as Verdict["evidenceQuality"],
    ...(Array.isArray(c.verdictAgreements) ? { agreements: c.verdictAgreements as string[] } : {}),
    ...(Array.isArray(c.verdictSplits) ? { splits: c.verdictSplits as string[] } : {}),
    ...(typeof c.verdictVerifyNote === "string" ? { verifyNote: c.verdictVerifyNote } : {}),
  };
}

interface SavedCouncilLookup {
  status: CouncilStatus | null;
  turns?: WizardTurn[];
  verdict: Verdict | null;
}

/**
 * Read-only lookup of the already-saved council (`GET /c/:slug.json`). Never
 * starts a second council or triggers a second payment.
 */
async function fetchSavedCouncil(slug: string): Promise<SavedCouncilLookup> {
  try {
    const res = await fetch(`/c/${encodeURIComponent(slug)}.json`);
    if (!res.ok) return { status: null, verdict: null };
    const data = (await res.json()) as SharedCouncilResponse;
    const turns = Array.isArray(data.turns)
      ? data.turns.map(toSavedWizardTurn).filter((t): t is WizardTurn => t !== null)
      : undefined;
    const rawStatus = data.council?.status;
    const status =
      typeof rawStatus === "string" && COUNCIL_STATUS_SET.has(rawStatus)
        ? (rawStatus as CouncilStatus)
        : null;
    const verdict = data.council ? toSavedVerdict(data.council) : null;
    return { status, ...(turns && turns.length > 0 ? { turns } : {}), verdict };
  } catch {
    return { status: null, verdict: null };
  }
}

export interface UseCouncilStreamOptions {
  /** Override the idle silence timeout (defaults to SSE_IDLE_TIMEOUT_MS = 20s). */
  idleTimeoutMs?: number;
  /** Override saved-council recovery poll interval (defaults to RECOVERY_POLL_INTERVAL_MS = 5s). */
  recoveryPollIntervalMs?: number;
  /** Override max saved-council recovery duration (defaults to RECOVERY_MAX_WAIT_MS = 60s). */
  recoveryMaxWaitMs?: number;
}

export function useCouncilStream(options: UseCouncilStreamOptions = {}) {
  const idleTimeoutMs = options.idleTimeoutMs ?? SSE_IDLE_TIMEOUT_MS;
  const pollIntervalMs = options.recoveryPollIntervalMs ?? RECOVERY_POLL_INTERVAL_MS;
  const maxRecoveryMs = options.recoveryMaxWaitMs ?? RECOVERY_MAX_WAIT_MS;
  const [state, dispatch] = useReducer(reducer, initialState);
  const runIdRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runIdRef.current += 1;
    };
  }, []);

  const start = useCallback(async (question: string, turnstileToken: string, wizardIds?: string[]) => {
    const myRunId = ++runIdRef.current;
    const isStale = () => !mountedRef.current || runIdRef.current !== myRunId;

    dispatch({ type: "reset" });
    let activeSlug: string | null = null;
    const controller = new AbortController();

    const recoverOrReport = async (reason: string) => {
      if (isStale()) return;
      if (activeSlug === null) {
        dispatch({ type: "streamError", message: reason });
        return;
      }

      const deadline = Date.now() + maxRecoveryMs;
      let latestTurns: WizardTurn[] | undefined;

      while (!isStale()) {
        const saved = await fetchSavedCouncil(activeSlug);
        if (isStale()) return;
        if (saved.turns) latestTurns = saved.turns;

        if (saved.verdict !== null) {
          dispatch({
            type: "recovered",
            wizardTurns: saved.turns ?? [],
            verdict: saved.verdict,
          });
          return;
        }
        // If the server already marked the council failed, stop polling right away.
        if (saved.status === COUNCIL_STATUS.error) {
          dispatch({
            type: "streamError",
            message: reason,
            ...(latestTurns ? { wizardTurns: latestTurns } : {}),
          });
          return;
        }

        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) break;

        dispatch({
          type: "recovering",
          ...(latestTurns ? { wizardTurns: latestTurns } : {}),
        });
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, remainingMs)));
      }

      if (isStale()) return;
      dispatch({
        type: "streamError",
        message: reason,
        ...(latestTurns ? { wizardTurns: latestTurns } : {}),
      });
    };

    try {
      const payload: CouncilRequest = { question, cfTurnstileToken: turnstileToken };
      if (wizardIds && wizardIds.length > 0) payload.wizardIds = wizardIds;
      const res = await fetch("/api/council", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (isStale()) return;
      if (!res.ok || !res.body) {
        dispatch({ type: "streamError", message: await refusalMessage(res) });
        return;
      }
      let sawDone = false;
      for await (const raw of parseSseStream(res.body, {
        idleTimeoutMs,
        onIdleTimeout: () => controller.abort(),
      })) {
        if (isStale()) return;
        const frame = toCouncilFrame(raw);
        if (frame === null) continue; // forward-compat: skip unknown events
        if (frame.event === COUNCIL_EVENTS.council) activeSlug = frame.data.id;
        if (frame.event === COUNCIL_EVENTS.done) sawDone = true;
        dispatch({ type: "frame", frame });
      }
      if (!sawDone) {
        await recoverOrReport("The tower went dark: The connection ended before the Guild finished.");
      }
    } catch (err) {
      if (err instanceof SseIdleTimeoutError) {
        await recoverOrReport("The tower went quiet before the Guild finished.");
      } else {
        await recoverOrReport(`The tower went dark: ${(err as Error).message ?? "Stream failed"}`);
      }
    }
  }, [idleTimeoutMs, pollIntervalMs, maxRecoveryMs]);

  return { state, start };
}
