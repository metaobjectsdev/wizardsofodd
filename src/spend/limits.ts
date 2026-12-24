import type { Env } from "../index";
import { DEFAULT_MAX_WIZARDS_PER_COUNCIL } from "../config/council-limits";

/** Money is counted in whole micro-dollars; see metaobjects/meta-spend-ledger.yaml. */
const MICRO_USD = 1_000_000;

/**
 * The worst one LLM attempt is expected to cost: about 4k prompt tokens plus the
 * full 1,024 output tokens on Sonnet 4.6. Also what an attempt is charged when its
 * real cost is unknown (the connection died, or the reply carried no usage).
 */
export const ATTEMPT_RESERVE_MICRO_USD = 30_000;

/** One call is up to two attempts: the generated wrappers retry a malformed reply once. */
export const CALL_RESERVE_MICRO_USD = 2 * ATTEMPT_RESERVE_MICRO_USD;

/** The worst a council of this many wizards is expected to cost: one call each, plus the verdict. */
export function councilReserveMicroUsd(wizards: number): number {
  return (wizards + 1) * CALL_RESERVE_MICRO_USD;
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
