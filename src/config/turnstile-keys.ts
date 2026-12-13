/**
 * Cloudflare Turnstile key checks shared by the Worker (GET /api/health) and the
 * production build (vite.config.ts).
 *
 * Cloudflare publishes dummy keys for testing: site keys like
 * 1x00000000000000000000AA (always passes) and secret keys like
 * 1x0000000000000000000000000000000AA. A test site key in the production bundle
 * makes the widget show "For testing only" and its tokens fail verification
 * against the real secret, so every council request is refused with 429.
 * Docs: https://developers.cloudflare.com/turnstile/troubleshooting/testing/
 */

const CLOUDFLARE_TEST_KEY = /^[123]x0{20,}[A-F]{2}$/;

/** True when the key is one of Cloudflare's published Turnstile test keys. */
export function isTurnstileTestKey(key: string): boolean {
  return CLOUDFLARE_TEST_KEY.test(key);
}

/** True when the site key is set and is not a Cloudflare test key. */
export function isRealTurnstileSiteKey(key: string | undefined): boolean {
  return typeof key === "string" && key.trim() !== "" && !isTurnstileTestKey(key);
}

/** Returns the site key, or throws when it is missing or a Cloudflare test key. */
export function requireProductionSiteKey(key: string | undefined): string {
  if (key === undefined || !isRealTurnstileSiteKey(key)) {
    throw new Error(
      `Turnstile site key ${key?.trim() ? `"${key}" is a Cloudflare test key` : "is missing"}: ` +
        "set wrangler.jsonc vars.TURNSTILE_SITE_KEY to the real wizardsofodd.com widget's site key " +
        "(see docs/runbook.md, Turnstile setup).",
    );
  }
  return key;
}
