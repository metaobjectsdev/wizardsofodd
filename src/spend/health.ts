import { getDb } from "../db/client";
import type { Env } from "../index";
import { closedState, type ClosedState, type ControlsEnv } from "./controls";
import { siteSpend } from "./ledger";
import { councilReserveMicroUsd, readLimits, type LimitsEnv } from "./limits";

export type SpendState = "ok" | "warn" | "capped" | ClosedState;

/** Where spending stands, as one word: the endpoint is public, so it never says how much. */
export async function spendState(env: ControlsEnv & Pick<Env, "DB"> & Partial<LimitsEnv>): Promise<SpendState> {
  const closed = await closedState(env);
  if (closed) return closed;
  const limits = readLimits(env);
  const { day, month } = await siteSpend(getDb(env));
  // Capped as soon as not even a one-wizard council fits: that is when asking stops.
  const next = councilReserveMicroUsd(1);
  if (day + next > limits.dailyCapMicroUsd || month + next > limits.monthlyCapMicroUsd) return "capped";
  if (day >= limits.dailyWarnMicroUsd || month >= limits.monthlyWarnMicroUsd) return "warn";
  return "ok";
}
