import { timed } from "@metaobjectsdev/runtime-ts/timers";
import { schema, type Db } from "../db/client";
import { Limit, LimitAppliesToEnum, LimitCountsEnum, LimitPerEnum } from "../db/generated/Limit";
import {
  EMIT_VERDICT_MAX_TOKENS,
  EMIT_VERDICT_MODEL,
  EMIT_WIZARD_TAKE_MAX_TOKENS,
  EMIT_WIZARD_TAKE_MODEL,
} from "../llm/generated/toolcalls";
import { attemptReserveMicroUsd } from "./pricing";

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

export interface LimitMessages {
  global: string;
  ip: string;
  visitor: string;
  spend: string;
  monthSpend: string;
  ipSpend: string;
  visitorSpend: string;
  tripped: string;
  blocked: string;
}

export interface SpendLimits {
  councilsPerDay: number;
  councilsPerIpPerDay: number;
  councilsPerVisitorPerDay: number;
  dailyCapMicroUsd: number;
  monthlyCapMicroUsd: number;
  dailyWarnMicroUsd: number | null;
  monthlyWarnMicroUsd: number | null;
  ipDailyCapMicroUsd: number;
  visitorDailyCapMicroUsd: number;
  /** Whole-site spend in any rolling 60 minutes. */
  burstCapMicroUsd: number;
  turnstileFailuresPerDay: number;
  messages: LimitMessages;
}

const COUNTS = LimitCountsEnum.enum;
const APPLIES = LimitAppliesToEnum.enum;
const PER = LimitPerEnum.enum;

const EXPECTED = {
  questionsPerDay: { counts: COUNTS.councils, appliesTo: APPLIES.site, per: PER.day },
  questionsPerAddress: { counts: COUNTS.councils, appliesTo: APPLIES.address, per: PER.day },
  questionsPerVisitor: { counts: COUNTS.councils, appliesTo: APPLIES.visitor, per: PER.day },
  moneyPerDay: { counts: COUNTS.spentMicroUsd, appliesTo: APPLIES.site, per: PER.day },
  moneyPerMonth: { counts: COUNTS.spentMicroUsd, appliesTo: APPLIES.site, per: PER.month },
  moneyPerAddress: { counts: COUNTS.spentMicroUsd, appliesTo: APPLIES.address, per: PER.day },
  moneyPerVisitor: { counts: COUNTS.spentMicroUsd, appliesTo: APPLIES.visitor, per: PER.day },
  moneyPerHour: { counts: COUNTS.spentMicroUsd, appliesTo: APPLIES.site, per: PER.hour },
  turnstileFailuresPerAddress: { counts: COUNTS.turnstileFailures, appliesTo: APPLIES.address, per: PER.day },
} as const;

type LimitCode = keyof typeof EXPECTED;

function nonNegInt(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= 0;
}

/**
 * Validates the nine Limit rows against what the code enforces. A missing row,
 * mismatched counts/appliesTo/per, bad max, or empty message returns null so the
 * caller fails closed. A missing warnAt leaves the limit usable and is reported
 * as a fault by the spending health check.
 */
export function parseLimits(rows: readonly Limit[]): SpendLimits | null {
  const byCode = new Map(rows.map((r) => [r.code, r]));
  const checked = {} as Record<LimitCode, Limit>;
  for (const [code, spec] of Object.entries(EXPECTED) as [LimitCode, (typeof EXPECTED)[LimitCode]][]) {
    const row = byCode.get(code);
    if (
      !row ||
      row.counts !== spec.counts ||
      row.appliesTo !== spec.appliesTo ||
      row.per !== spec.per ||
      !nonNegInt(row.max) ||
      typeof row.message !== "string" ||
      row.message.trim() === ""
    ) {
      return null;
    }
    checked[code] = row;
  }
  const warn = (v: number | null | undefined): number | null => (nonNegInt(v) ? v : null);
  return {
    councilsPerDay: checked.questionsPerDay.max,
    councilsPerIpPerDay: checked.questionsPerAddress.max,
    councilsPerVisitorPerDay: checked.questionsPerVisitor.max,
    dailyCapMicroUsd: checked.moneyPerDay.max,
    monthlyCapMicroUsd: checked.moneyPerMonth.max,
    dailyWarnMicroUsd: warn(checked.moneyPerDay.warnAt),
    monthlyWarnMicroUsd: warn(checked.moneyPerMonth.warnAt),
    ipDailyCapMicroUsd: checked.moneyPerAddress.max,
    visitorDailyCapMicroUsd: checked.moneyPerVisitor.max,
    burstCapMicroUsd: checked.moneyPerHour.max,
    turnstileFailuresPerDay: checked.turnstileFailuresPerAddress.max,
    messages: {
      global: checked.questionsPerDay.message,
      ip: checked.questionsPerAddress.message,
      visitor: checked.questionsPerVisitor.message,
      spend: checked.moneyPerDay.message,
      monthSpend: checked.moneyPerMonth.message,
      ipSpend: checked.moneyPerAddress.message,
      visitorSpend: checked.moneyPerVisitor.message,
      tripped: checked.moneyPerHour.message,
      blocked: checked.turnstileFailuresPerAddress.message,
    },
  };
}

export async function readLimits(db: Db): Promise<SpendLimits | null> {
  try {
    return parseLimits(await timed(Limit.$fullName, "list", () => db.select().from(schema.limits)));
  } catch (err) {
    console.error("[spend] could not read usage_limit; failing closed", err);
    return null;
  }
}
