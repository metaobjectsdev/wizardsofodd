import { getDb } from "../db/client";
import type { Env } from "../index";
import { closedState, type ClosedState, type ControlsEnv } from "./controls";
import { siteSpend } from "./ledger";
import { councilReserveMicroUsd, readLimits } from "./limits";

export type SpendState = "ok" | "warn" | "capped" | "fault" | ClosedState;

/** Where spending stands, as one word: the endpoint is public, so it never says how much. */
export async function spendState(env: ControlsEnv & Pick<Env, "DB">): Promise<SpendState> {
  const closed = await closedState(env);
  if (closed) return closed;
  const db = getDb(env);
  const limits = await readLimits(db);
  if (!limits) return "fault";
  const { day, month } = await siteSpend(db);
  // Capped as soon as not even a one-wizard council fits: that is when asking stops.
  const next = councilReserveMicroUsd(1);
  if (day + next > limits.dailyCapMicroUsd || month + next > limits.monthlyCapMicroUsd) return "capped";
  if (limits.dailyWarnMicroUsd === null || limits.monthlyWarnMicroUsd === null) return "fault";
  if (day >= limits.dailyWarnMicroUsd || month >= limits.monthlyWarnMicroUsd) return "warn";
  return "ok";
}
