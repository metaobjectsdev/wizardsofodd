import type { Env } from "../index";
import { DEFAULT_MAX_WIZARDS_PER_COUNCIL } from "../config/council-limits";
import {
  EMIT_VERDICT_MAX_TOKENS,
  EMIT_VERDICT_MODEL,
  EMIT_WIZARD_TAKE_MAX_TOKENS,
  EMIT_WIZARD_TAKE_MODEL,
} from "../llm/generated/toolcalls";
import { attemptReserveMicroUsd } from "./pricing";

/** Money is counted in whole micro-dollars; see metaobjects/meta-spend-ledger.yaml. */
const MICRO_USD = 1_000_000;

/**
 * Worst-case single-attempt reserve for a wizard call, derived from its declared
 * model price and `@maxTokens` (4k input at cache-write rate + full output).
 */
export const WIZARD_ATTEMPT_RESERVE_MICRO_USD = attemptReserveMicroUsd(
  EMIT_WIZARD_TAKE_MODEL,
  EMIT_WIZARD_TAKE_MAX_TOKENS,
);

/**
 * Worst-case single-attempt reserve for a verdict call, derived from its declared
 * model price and `@maxTokens` (4k input at cache-write rate + full output).
 */
export const VERDICT_ATTEMPT_RESERVE_MICRO_USD = attemptReserveMicroUsd(
  EMIT_VERDICT_MODEL,
  EMIT_VERDICT_MAX_TOKENS,
);

/** One call is up to two attempts: the generated wrappers retry a malformed reply once. */
export const WIZARD_CALL_RESERVE_MICRO_USD = 2 * WIZARD_ATTEMPT_RESERVE_MICRO_USD;
export const VERDICT_CALL_RESERVE_MICRO_USD = 2 * VERDICT_ATTEMPT_RESERVE_MICRO_USD;

/**
 * Worst-case single-attempt reserve for a billed call whose usage is unknown
 * (e.g. a dropped connection or stalled stream). Throws if `model` is unpriced.
 */
export function attemptReserveForModel(model: string): number {
  if (model === EMIT_WIZARD_TAKE_MODEL) return WIZARD_ATTEMPT_RESERVE_MICRO_USD;
  if (model === EMIT_VERDICT_MODEL) return VERDICT_ATTEMPT_RESERVE_MICRO_USD;
  return attemptReserveMicroUsd(model, Math.max(EMIT_WIZARD_TAKE_MAX_TOKENS, EMIT_VERDICT_MAX_TOKENS));
}

/** The worst a council of this many wizards is expected to cost: one call each, plus the verdict. */
export function councilReserveMicroUsd(wizards: number): number {
  return wizards * WIZARD_CALL_RESERVE_MICRO_USD + VERDICT_CALL_RESERVE_MICRO_USD;
}

export type LimitsEnv = Pick<
  Env,
  | "MAX_QUESTIONS_PER_DAY"
  | "GLOBAL_MAX_PER_DAY"
  | "IP_MAX_PER_DAY"
  | "MAX_WIZARDS_PER_COUNCIL"
  | "DAILY_SPEND_CAP_USD"
  | "MONTHLY_SPEND_CAP_USD"
  | "DAILY_SPEND_WARN_USD"
  | "MONTHLY_SPEND_WARN_USD"
  | "SOURCE_DAILY_SPEND_CAP_USD"
  | "BURST_SPEND_CAP_USD"
  | "TURNSTILE_FAILURES_PER_DAY"
>;

export interface SpendLimits {
  councilsPerDay: number;
  councilsPerIpPerDay: number;
  councilsPerVisitorPerDay: number;
  wizardsPerCouncil: number;
  dailyCapMicroUsd: number;
  monthlyCapMicroUsd: number;
  dailyWarnMicroUsd: number;
  monthlyWarnMicroUsd: number;
  /** Per source address and per visitor cookie, each. */
  sourceDailyCapMicroUsd: number;
  /** Whole-site spend in any rolling 60 minutes. */
  burstCapMicroUsd: number;
  turnstileFailuresPerDay: number;
}

/** A missing or unreadable var falls back to the shipped limit, never to "no limit". */
function limit(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function readLimits(env: Partial<LimitsEnv>): SpendLimits {
  const usd = (raw: string | undefined, fallback: number) => Math.round(limit(raw, fallback) * MICRO_USD);
  return {
    councilsPerDay: limit(env.GLOBAL_MAX_PER_DAY, 30),
    councilsPerIpPerDay: limit(env.IP_MAX_PER_DAY, 5),
    councilsPerVisitorPerDay: limit(env.MAX_QUESTIONS_PER_DAY, 5),
    wizardsPerCouncil: limit(env.MAX_WIZARDS_PER_COUNCIL, DEFAULT_MAX_WIZARDS_PER_COUNCIL),
    dailyCapMicroUsd: usd(env.DAILY_SPEND_CAP_USD, 2),
    monthlyCapMicroUsd: usd(env.MONTHLY_SPEND_CAP_USD, 20),
    dailyWarnMicroUsd: usd(env.DAILY_SPEND_WARN_USD, 0.5),
    monthlyWarnMicroUsd: usd(env.MONTHLY_SPEND_WARN_USD, 10),
    sourceDailyCapMicroUsd: usd(env.SOURCE_DAILY_SPEND_CAP_USD, 0.6),
    burstCapMicroUsd: usd(env.BURST_SPEND_CAP_USD, 0.75),
    turnstileFailuresPerDay: limit(env.TURNSTILE_FAILURES_PER_DAY, 3),
  };
}
