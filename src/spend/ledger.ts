// The spend ledger: every limit that has to hold under concurrency.
//
// A council is admitted by ONE conditional UPDATE that checks every count and dollar
// limit and takes the council's place under all of them, or changes nothing. D1 runs
// writes one at a time, so of any number of simultaneous requests only as many as
// fit get through. No limit here is ever read, compared in the Worker, then written.
import { timed } from "@metaobjectsdev/runtime-ts/timers";
import { and, eq, gte, inArray, lte, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { schema, type Db } from "../db/client";
import { SpendLedger } from "../db/generated/SpendLedger";
import type { SpendLimits } from "./limits";

const { councils, spendLedgers } = schema;

const SITE_SCOPE = "all";
const ipScope = (ipHash: string) => `i:${ipHash}`;
const visitorScope = (visitorId: string) => `v:${visitorId}`;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

/** An admitted council's place in the ledger. It stays on its day, even past midnight. */
export interface Admission {
  day: string;
  ipHash: string;
  visitorId: string;
  reservedMicroUsd: number;
}

export type RefusalReason = "global" | "visitor" | "ip" | "visitor-spend" | "ip-spend" | "spend" | "month-spend";

export interface AdmitArgs {
  ipHash: string;
  visitorId: string;
  /** The council's worst-case cost, held until it settles. */
  reserveMicroUsd: number;
  limits: SpendLimits;
  now?: number;
}

const scopesOf = (a: { ipHash: string; visitorId: string }) => [
  SITE_SCOPE,
  ipScope(a.ipHash),
  visitorScope(a.visitorId),
];

/**
 * The month's site-wide spend, plus what councils in flight may still spend.
 * Reservations older than yesterday belong to councils that died before settling;
 * they are ignored so that a crash cannot hold down the month's budget.
 */
function monthTotal(db: Db, now: number) {
  const m = alias(spendLedgers, "m");
  const day = utcDay(now);
  return db
    .select({
      total: sql<number>`coalesce(sum(${m.spentMicroUsd} + case when ${m.day} >= ${utcDay(now - DAY_MS)} then ${m.reservedMicroUsd} else 0 end), 0)`,
    })
    .from(m)
    .where(and(eq(m.scope, SITE_SCOPE), gte(m.day, `${day.slice(0, 7)}-01`), lte(m.day, day)));
}

/** Admits a council against every limit at once, or says which limit refused it. */
export async function admitCouncil(db: Db, args: AdmitArgs): Promise<Admission | RefusalReason> {
  return timed(SpendLedger.$fullName, "admitCouncil", async () => {
    const { limits, reserveMicroUsd } = args;
    const now = args.now ?? Date.now();
    const day = utcDay(now);
    const scopes = scopesOf(args);

    const l = alias(spendLedgers, "l");
    const held = sql`${l.spentMicroUsd} + ${l.reservedMicroUsd}`;
    // The site's caps are hard: the whole worst case has to fit under them. A source is
    // refused once it has reached its cap, so an honest visitor is not turned away for a
    // worst case that never happens; the meter stops a council that crosses it.
    const overALimit = db
      .select({ one: sql`1` })
      .from(l)
      .where(
        and(
          eq(l.day, day),
          or(
            and(
              eq(l.scope, SITE_SCOPE),
              or(gte(l.councils, limits.councilsPerDay), sql`${held} + ${reserveMicroUsd} > ${limits.dailyCapMicroUsd}`),
            ),
            and(
              eq(l.scope, ipScope(args.ipHash)),
              or(gte(l.councils, limits.councilsPerIpPerDay), sql`${held} >= ${limits.ipDailyCapMicroUsd}`),
            ),
            and(
              eq(l.scope, visitorScope(args.visitorId)),
              or(gte(l.councils, limits.councilsPerVisitorPerDay), sql`${held} >= ${limits.visitorDailyCapMicroUsd}`),
            ),
          ),
        ),
      );

    // One batch is one transaction, so the rows are there when the UPDATE runs.
    const [, admitted] = await db.batch([
      db.insert(spendLedgers).values(scopes.map((scope) => ({ day, scope }))).onConflictDoNothing(),
      db
        .update(spendLedgers)
        .set({
          councils: sql`${spendLedgers.councils} + 1`,
          reservedMicroUsd: sql`${spendLedgers.reservedMicroUsd} + ${reserveMicroUsd}`,
        })
        .where(
          and(
            eq(spendLedgers.day, day),
            inArray(spendLedgers.scope, scopes),
            notExists(overALimit),
            sql`(${monthTotal(db, now)}) + ${reserveMicroUsd} <= ${limits.monthlyCapMicroUsd}`,
          ),
        )
        .returning({ scope: spendLedgers.scope }),
    ]);
    if (admitted.length > 0) {
      return { day, ipHash: args.ipHash, visitorId: args.visitorId, reservedMicroUsd: reserveMicroUsd };
    }

    // Refused. Only the wording of the refusal depends on this read, so it can race.
    const rows = await db
      .select()
      .from(spendLedgers)
      .where(and(eq(spendLedgers.day, day), inArray(spendLedgers.scope, scopes)));
    const row = (scope: string) => rows.find((r) => r.scope === scope);
    const site = row(SITE_SCOPE);
    const ip = row(ipScope(args.ipHash));
    const visitor = row(visitorScope(args.visitorId));
    const atCap = (r: typeof ip, cap: number) =>
      (r?.spentMicroUsd ?? 0) + (r?.reservedMicroUsd ?? 0) >= cap;
    if ((site?.councils ?? 0) >= limits.councilsPerDay) return "global";
    if ((ip?.councils ?? 0) >= limits.councilsPerIpPerDay) return "ip";
    if ((visitor?.councils ?? 0) >= limits.councilsPerVisitorPerDay) return "visitor";
    if (atCap(ip, limits.ipDailyCapMicroUsd)) return "ip-spend";
    if (atCap(visitor, limits.visitorDailyCapMicroUsd)) return "visitor-spend";
    if ((site?.spentMicroUsd ?? 0) + (site?.reservedMicroUsd ?? 0) + reserveMicroUsd > limits.dailyCapMicroUsd) {
      return "spend";
    }
    return "month-spend";
  });
}

/** Spend per limit after a charge, for the meter to compare against the caps. */
export interface ChargeTotals {
  siteDay: number;
  ipDay: number;
  visitorDay: number;
  siteLastHour: number;
}

/** Moves a finished LLM attempt from reserved to spent, and onto its council. */
export async function chargeCouncil(
  db: Db,
  admission: Admission,
  councilId: string,
  charge: { costMicroUsd: number; releaseMicroUsd: number },
  now = Date.now(),
): Promise<ChargeTotals> {
  return timed(SpendLedger.$fullName, "chargeCouncil", async () => {
    const [rows, , [hour]] = await db.batch([
      db
        .update(spendLedgers)
        .set({
          spentMicroUsd: sql`${spendLedgers.spentMicroUsd} + ${charge.costMicroUsd}`,
          reservedMicroUsd: sql`max(0, ${spendLedgers.reservedMicroUsd} - ${charge.releaseMicroUsd})`,
        })
        .where(and(eq(spendLedgers.day, admission.day), inArray(spendLedgers.scope, scopesOf(admission))))
        .returning({ scope: spendLedgers.scope, spent: spendLedgers.spentMicroUsd }),
      db
        .update(councils)
        .set({ costMicroUsd: sql`coalesce(${councils.costMicroUsd}, 0) + ${charge.costMicroUsd}` })
        .where(eq(councils.id, councilId)),
      db
        .select({ total: sql<number>`coalesce(sum(${councils.costMicroUsd}), 0)` })
        .from(councils)
        .where(gte(councils.createdAt, now - HOUR_MS)),
    ]);
    const spent = (scope: string) => rows.find((r) => r.scope === scope)?.spent ?? 0;
    return {
      siteDay: spent(SITE_SCOPE),
      ipDay: spent(ipScope(admission.ipHash)),
      visitorDay: spent(visitorScope(admission.visitorId)),
      siteLastHour: hour?.total ?? 0,
    };
  });
}

/** Gives back what a finished council reserved and did not spend. */
export async function releaseReservation(db: Db, admission: Admission, microUsd: number): Promise<void> {
  if (microUsd <= 0) return;
  await timed(SpendLedger.$fullName, "releaseReservation", () =>
    db
      .update(spendLedgers)
      .set({ reservedMicroUsd: sql`max(0, ${spendLedgers.reservedMicroUsd} - ${microUsd})` })
      .where(and(eq(spendLedgers.day, admission.day), inArray(spendLedgers.scope, scopesOf(admission)))),
  );
}

/** Counts a failed Turnstile challenge and returns the address's total for the day. */
export async function countTurnstileFailure(db: Db, ipHash: string, now = Date.now()): Promise<number> {
  return timed(SpendLedger.$fullName, "countTurnstileFailure", async () => {
    const [row] = await db
      .insert(spendLedgers)
      .values({ day: utcDay(now), scope: ipScope(ipHash), turnstileFailures: 1 })
      .onConflictDoUpdate({
        target: [spendLedgers.day, spendLedgers.scope],
        set: { turnstileFailures: sql`${spendLedgers.turnstileFailures} + 1` },
      })
      .returning({ failures: spendLedgers.turnstileFailures });
    return row.failures;
  });
}

/** Settled site-wide spend for the current UTC day and month. */
export async function siteSpend(db: Db, now = Date.now()): Promise<{ day: number; month: number }> {
  return timed(SpendLedger.$fullName, "siteSpend", async () => {
    const day = utcDay(now);
    const [row] = await db
      .select({
        day: sql<number>`coalesce(sum(case when ${spendLedgers.day} = ${day} then ${spendLedgers.spentMicroUsd} else 0 end), 0)`,
        month: sql<number>`coalesce(sum(${spendLedgers.spentMicroUsd}), 0)`,
      })
      .from(spendLedgers)
      .where(
        and(
          eq(spendLedgers.scope, SITE_SCOPE),
          gte(spendLedgers.day, `${day.slice(0, 7)}-01`),
          lte(spendLedgers.day, day),
        ),
      );
    return row;
  });
}
