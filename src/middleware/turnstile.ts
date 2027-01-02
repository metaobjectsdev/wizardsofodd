/**
 * Cloudflare Turnstile token verification.
 * Docs: https://developers.cloudflare.com/turnstile/get-started/server-side-validation/
 *
 * Fails closed: only "passed" may proceed. Never throws.
 * Test-bypass: when secret === TEST_BYPASS_TURNSTILE AND a token is present,
 * passes WITHOUT calling out. Missing tokens are always rejected so
 * "did the client even include the field?" tests still work in bypass mode.
 */
import { defaultTimers, timerElapsed, timerNow } from "@metaobjectsdev/runtime-ts/timers";
import { TURNSTILE_TIMEOUT_MS } from "../config/council-limits";

const SITE_VERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TURNSTILE_TIMER_NAME = "turnstile::TurnstileApi";
export const TEST_BYPASS_SECRET = "TEST_BYPASS_TURNSTILE";

/**
 * "rejected" is the visitor's failure and counts towards blocking their address;
 * "unavailable" is ours or Cloudflare's (an outage, a bad secret) and must not.
 */
export type TurnstileOutcome = "passed" | "rejected" | "unavailable";

// Siteverify error codes that blame the visitor's token. Any other code, or none, is on our side.
const VISITOR_ERROR_CODES = new Set(["missing-input-response", "invalid-input-response", "timeout-or-duplicate"]);

export interface TurnstileVerifyParams {
  token: string;
  secret: string;
  /** Optional but recommended — CF uses it for fingerprinting. */
  remoteIp?: string;
  /** Abort the request after this many ms; defaults to TURNSTILE_TIMEOUT_MS (10s). */
  timeoutMs?: number;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

export async function verifyTurnstile(p: TurnstileVerifyParams): Promise<TurnstileOutcome> {
  // A missing token is always rejected — even the bypass cannot rescue it.
  // This keeps "client forgot to include the field" tests honest in dev/CI.
  if (!p.token) return "rejected";
  if (p.secret === TEST_BYPASS_SECRET) return "passed";

  const doFetch = p.fetchImpl ?? fetch;
  const body = new URLSearchParams();
  body.set("secret", p.secret);
  body.set("response", p.token);
  if (p.remoteIp) body.set("remoteip", p.remoteIp);

  const timeoutMs = p.timeoutMs ?? TURNSTILE_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let activeResponse: Response | null = null;

  const verify = async (): Promise<TurnstileOutcome> => {
    const res = await doFetch(SITE_VERIFY, { method: "POST", body, signal: controller.signal });
    activeResponse = res;
    if (!res.ok) return "unavailable";
    const data = (await res.json()) as { success?: boolean; "error-codes"?: string[] };
    if (data.success === true) return "passed";
    return data["error-codes"]?.some((code) => VISITOR_ERROR_CODES.has(code)) ? "rejected" : "unavailable";
  };

  const start = timerNow();
  let outcome: TurnstileOutcome = "unavailable";

  try {
    outcome = await Promise.race([
      verify(),
      new Promise<TurnstileOutcome>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          void activeResponse?.body?.cancel().catch(() => {});
          resolve("unavailable");
        }, timeoutMs);
      }),
    ]);
    return outcome;
  } catch {
    outcome = "unavailable";
    return outcome;
  } finally {
    clearTimeout(timer);
    defaultTimers.record(TURNSTILE_TIMER_NAME, "verifyToken", timerElapsed(start), outcome === "unavailable");
  }
}
