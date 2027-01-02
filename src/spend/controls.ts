// The site's on/off controls and block list, in the RATE_LIMIT KV namespace. KV
// reaches every edge within about a minute, which suits a switch; anything that has
// to be exact under concurrency lives in D1 instead (./ledger.ts).
import { timed } from "@metaobjectsdev/runtime-ts/timers";
import type { Env } from "../index";

const CONTROLS_TIMER_NAME = "wizardsofodd::Controls";

/** Set by an operator with scripts/kill-switch.sh. */
export const KILL_KEY = "ctl:kill";
/** Set by the Worker when the rolling-hour spend passes its cap (./meter.ts). */
export const TRIP_KEY = "ctl:trip";
const BLOCK_PREFIX = "blk:i:";

const BLOCK_TTL_SECONDS = 7 * 24 * 60 * 60;
// KV refuses a shorter expirationTtl.
const MIN_TTL_SECONDS = 60;

export type ClosedState = "killed" | "tripped";
export type ControlsEnv = Pick<Env, "RATE_LIMIT" | "KILL_SWITCH">;

/** Why the site is closed, or null while it is open. */
export async function closedState(env: ControlsEnv): Promise<ClosedState | null> {
  if (env.KILL_SWITCH === "on") return "killed";
  const [kill, trip] = await timed(CONTROLS_TIMER_NAME, "closedState", () =>
    Promise.all([env.RATE_LIMIT.get(KILL_KEY), env.RATE_LIMIT.get(TRIP_KEY)]),
  );
  if (kill !== null && kill !== "off") return "killed";
  return trip === null ? null : "tripped";
}

/** Closes the site until the next UTC midnight, or until the key is deleted. */
export async function tripBreaker(kv: KVNamespace, now = new Date()): Promise<void> {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  const ttl = Math.max(MIN_TTL_SECONDS, Math.ceil((midnight - now.getTime()) / 1000));
  await timed(CONTROLS_TIMER_NAME, "tripBreaker", () => kv.put(TRIP_KEY, now.toISOString(), { expirationTtl: ttl }));
}

export async function isBlocked(kv: KVNamespace, ipHash: string): Promise<boolean> {
  return (await timed(CONTROLS_TIMER_NAME, "isBlocked", () => kv.get(BLOCK_PREFIX + ipHash))) !== null;
}

/** Refuses every request from this address for seven days, after repeated Turnstile failures. */
export async function blockIp(kv: KVNamespace, ipHash: string): Promise<void> {
  await timed(CONTROLS_TIMER_NAME, "blockIp", () =>
    kv.put(BLOCK_PREFIX + ipHash, "turnstile", { expirationTtl: BLOCK_TTL_SECONDS }),
  );
}

/**
 * The first 16 hex chars of the address's SHA-256. 64 bits is plenty to tell the
 * day's visitors apart, and storing only the hash keeps to ADR-0007's
 * anonymous-first stance.
 */
export async function hashIp(ip: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}
