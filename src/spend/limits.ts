import { schema, type Db } from "../db/client";
import { LimitAppliesToEnum, LimitCountsEnum, LimitPerEnum, type Limit } from "../db/generated/Limit";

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
    return parseLimits(await db.select().from(schema.limits));
  } catch (err) {
    console.error("[spend] could not read usage_limit; failing closed", err);
    return null;
  }
}
