import type { Db } from "../db/client";
import { closedState, tripBreaker, type ControlsEnv } from "./controls";
import { chargeCouncil, releaseReservation, type Admission } from "./ledger";
import {
  attemptReserveForModel,
  VERDICT_CALL_RESERVE_MICRO_USD,
  WIZARD_CALL_RESERVE_MICRO_USD,
  type SpendLimits,
} from "./limits";
import { costMicroUsd, type AnthropicUsage } from "./pricing";

export type CallKind = "wizard" | "verdict";

/** What a council needs from its budget. */
export interface CouncilBudget {
  /** Asked before every LLM call; false ends the council early. */
  mayCall(kind?: CallKind): Promise<boolean>;
  /** Told about every LLM attempt that may have cost money; null usage means the cost is unknown. */
  onUsage(model: string, usage: AnthropicUsage | null): Promise<void>;
}

/** Spends one admitted council's reservation and applies the caps as it goes. */
export class CouncilMeter implements CouncilBudget {
  private reserved: number;
  private stopped = false;

  constructor(
    private readonly env: ControlsEnv,
    private readonly db: Db,
    private readonly councilId: string,
    private readonly admission: Admission,
    private readonly limits: SpendLimits,
  ) {
    this.reserved = admission.reservedMicroUsd;
  }

  async mayCall(kind: CallKind = "wizard"): Promise<boolean> {
    // The call's worst case has to be covered by what this council still holds.
    const needed = kind === "verdict" ? VERDICT_CALL_RESERVE_MICRO_USD : WIZARD_CALL_RESERVE_MICRO_USD;
    if (this.stopped || this.reserved < needed) return false;
    return (await closedState(this.env)) === null;
  }

  /** Never throws: a paid-for answer is still delivered, but no further call is made. */
  async onUsage(model: string, usage: AnthropicUsage | null): Promise<void> {
    let cost: number;
    try {
      cost = costMicroUsd(model, usage) ?? attemptReserveForModel(model);
    } catch (err) {
      this.stopped = true;
      console.error("[spend] unpriced model; refusing to guess cost and stopping the council", err);
      return;
    }
    const release = Math.min(cost, this.reserved);
    try {
      const totals = await chargeCouncil(this.db, this.admission, this.councilId, {
        costMicroUsd: cost,
        releaseMicroUsd: release,
      });
      this.reserved -= release;
      const { limits } = this;
      const ipAtCap = totals.ipDay >= limits.sourceDailyCapMicroUsd;
      const burst = totals.siteLastHour > limits.burstCapMicroUsd;
      if (
        ipAtCap ||
        burst ||
        totals.visitorDay >= limits.sourceDailyCapMicroUsd ||
        totals.siteDay >= limits.dailyCapMicroUsd
      ) {
        this.stopped = true;
      }
      if (burst) await tripBreaker(this.env.RATE_LIMIT);
    } catch (err) {
      this.stopped = true;
      console.error("[spend] could not record a charge; stopping the council", err);
    }
  }

  /** Gives back whatever was not spent. Call once the council is over, however it ended. */
  async close(): Promise<void> {
    const unspent = this.reserved;
    this.reserved = 0;
    await releaseReservation(this.db, this.admission, unspent);
  }
}
