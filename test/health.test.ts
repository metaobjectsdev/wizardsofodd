import { SELF, env } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import { checkHealth, type HealthEnv } from "../src/handlers/health";

// The test pool runs with TURNSTILE_SECRET = the test bypass (vitest.config.workers.ts),
// so the real endpoint reports that one check as failing; the rest use the real
// bindings: the committed public/ build, the test D1 and KV.
const REAL_SECRET = "0x4AAAAAAA-a-real-looking-secret";

function healthEnv(overrides: Partial<HealthEnv> = {}): HealthEnv {
  return {
    ASSETS: env.ASSETS,
    DB: env.DB,
    RATE_LIMIT: env.RATE_LIMIT,
    TURNSTILE_SITE_KEY: env.TURNSTILE_SITE_KEY,
    TURNSTILE_SECRET: REAL_SECRET,
    ...overrides,
  };
}

describe("GET /api/health", () => {
  it("answers 503 and names the failing check when the Turnstile secret is the test bypass", async () => {
    const res = await SELF.fetch("https://wizardsofodd.com/api/health");
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      ok: false,
      checks: { turnstileSiteKey: true, turnstileSecret: false, bundleSiteKey: true, d1: true, kv: true },
    });
  });
});

describe("checkHealth", () => {
  it("is ok when the site key, secret, bundle, D1 and KV are all real", async () => {
    expect(await checkHealth(healthEnv())).toEqual({
      ok: true,
      checks: { turnstileSiteKey: true, turnstileSecret: true, bundleSiteKey: true, d1: true, kv: true },
    });
  });

  it("fails on a Cloudflare test site key, which the bundle then does not match either", async () => {
    const r = await checkHealth(healthEnv({ TURNSTILE_SITE_KEY: "1x00000000000000000000AA" }));
    expect(r.ok).toBe(false);
    expect(r.checks.turnstileSiteKey).toBe(false);
    expect(r.checks.bundleSiteKey).toBe(false);
  });

  it("fails when the bundle was built with a different site key than the Worker's", async () => {
    const r = await checkHealth(healthEnv({ TURNSTILE_SITE_KEY: "0x4AAAAAAAnot-the-built-key" }));
    expect(r.checks.turnstileSiteKey).toBe(true);
    expect(r.checks.bundleSiteKey).toBe(false);
    expect(r.ok).toBe(false);
  });

  it("fails on a missing secret or a Cloudflare test secret", async () => {
    for (const secret of ["", "1x0000000000000000000000000000000AA"]) {
      const r = await checkHealth(healthEnv({ TURNSTILE_SECRET: secret }));
      expect(r.checks.turnstileSecret).toBe(false);
      expect(r.ok).toBe(false);
    }
  });

  it("fails the D1 and KV checks when those bindings throw", async () => {
    const broken = new Proxy({}, { get: () => { throw new Error("binding down"); } });
    const r = await checkHealth(healthEnv({ DB: broken as D1Database, RATE_LIMIT: broken as KVNamespace }));
    expect(r.checks.d1).toBe(false);
    expect(r.checks.kv).toBe(false);
    expect(r.ok).toBe(false);
  });
});
