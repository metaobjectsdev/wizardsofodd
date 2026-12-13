import { env } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import {
  isTurnstileTestKey,
  isRealTurnstileSiteKey,
  requireProductionSiteKey,
} from "../src/config/turnstile-keys";

const TEST_SITE_KEYS = [
  "1x00000000000000000000AA",
  "2x00000000000000000000AB",
  "1x00000000000000000000BB",
  "2x00000000000000000000BB",
  "3x00000000000000000000FF",
];
const TEST_SECRET_KEYS = [
  "1x0000000000000000000000000000000AA",
  "2x0000000000000000000000000000000AA",
  "3x0000000000000000000000000000000AA",
];
const REAL_LOOKING = "0x4AAAAAAAexampleKey-1";

describe("Turnstile key checks", () => {
  it("recognises every Cloudflare test site key and test secret", () => {
    for (const k of [...TEST_SITE_KEYS, ...TEST_SECRET_KEYS]) expect(isTurnstileTestKey(k)).toBe(true);
  });

  it("does not flag a real widget key", () => {
    expect(isTurnstileTestKey(REAL_LOOKING)).toBe(false);
    expect(isRealTurnstileSiteKey(REAL_LOOKING)).toBe(true);
  });

  it("rejects a missing, blank or test site key for production", () => {
    expect(() => requireProductionSiteKey(undefined)).toThrow(/missing/);
    expect(() => requireProductionSiteKey("  ")).toThrow(/missing/);
    expect(() => requireProductionSiteKey("1x00000000000000000000AA")).toThrow(/test key/);
    expect(requireProductionSiteKey(REAL_LOOKING)).toBe(REAL_LOOKING);
  });

  it("wrangler.jsonc ships a real site key, not a Cloudflare test key", () => {
    expect(isRealTurnstileSiteKey(env.TURNSTILE_SITE_KEY)).toBe(true);
  });
});
