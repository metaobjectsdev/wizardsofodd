/**
 * Cloudflare Turnstile token verification.
 * Docs: https://developers.cloudflare.com/turnstile/get-started/server-side-validation/
 *
 * Fails closed: only "passed" may proceed. Never throws.
 * Test-bypass: when secret === TEST_BYPASS_TURNSTILE AND a token is present,
 * passes WITHOUT calling out. Missing tokens are always rejected so
 * "did the client even include the field?" tests still work in bypass mode.
 */

const SITE_VERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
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

  try {
    const res = await doFetch(SITE_VERIFY, { method: "POST", body });
    if (!res.ok) return "unavailable";
    const data = (await res.json()) as { success?: boolean; "error-codes"?: string[] };
    if (data.success === true) return "passed";
    return data["error-codes"]?.some((code) => VISITOR_ERROR_CODES.has(code)) ? "rejected" : "unavailable";
  } catch {
    return "unavailable";
  }
}
