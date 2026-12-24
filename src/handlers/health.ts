import type { Hono } from "hono";
import type { Env } from "../index";
import { isRealTurnstileSiteKey, isTurnstileTestKey } from "../config/turnstile-keys";
import { TEST_BYPASS_SECRET } from "../middleware/turnstile";
import { spendState } from "../spend/health";

/**
 * GET /api/health — a cheap readiness probe for an external monitor. It makes
 * no LLM call and no Turnstile verification call; it only reads the Worker's
 * own config, its static assets, one D1 `SELECT 1` and one KV read. It answers
 * 503 when any check fails, so a monitor can alert on the status code alone.
 */

export interface HealthChecks {
  /** TURNSTILE_SITE_KEY is set and is not a Cloudflare test key. */
  turnstileSiteKey: boolean;
  /** TURNSTILE_SECRET is set and is neither the test bypass nor a Cloudflare test secret. */
  turnstileSecret: boolean;
  /** The served JS bundle carries TURNSTILE_SITE_KEY and no Cloudflare test site key. */
  bundleSiteKey: boolean;
  /** D1 answers a query. */
  d1: boolean;
  /** The rate-limit KV namespace answers a read. */
  kv: boolean;
}

export interface HealthReport {
  ok: boolean;
  checks: HealthChecks;
}

export type HealthEnv = Pick<Env, "ASSETS" | "DB" | "RATE_LIMIT" | "TURNSTILE_SITE_KEY" | "TURNSTILE_SECRET">;

// Any origin works for the ASSETS binding; only the path is used.
const ASSET_ORIGIN = "https://assets.invalid";
// The built SPA shell loads one module bundle, e.g. /assets/index-DkYbVhYi.js.
const BUNDLE_SRC = /<script[^>]+src="(\/assets\/[^"]+\.js)"/;
// A Cloudflare test site key anywhere in the bundle text.
const TEST_SITE_KEY_IN_TEXT = /[123]x0{20}[A-F]{2}/;

function turnstileSecretIsReal(secret: string | undefined): boolean {
  return typeof secret === "string" && secret.trim() !== "" && secret !== TEST_BYPASS_SECRET && !isTurnstileTestKey(secret);
}

async function bundleCarriesSiteKey(assets: Fetcher, siteKey: string | undefined): Promise<boolean> {
  if (siteKey === undefined || !isRealTurnstileSiteKey(siteKey)) return false;
  const shell = await assets.fetch(`${ASSET_ORIGIN}/`);
  if (!shell.ok) return false;
  const src = BUNDLE_SRC.exec(await shell.text())?.[1];
  if (!src) return false;
  const bundle = await assets.fetch(`${ASSET_ORIGIN}${src}`);
  if (!bundle.ok) return false;
  const js = await bundle.text();
  return js.includes(siteKey) && !TEST_SITE_KEY_IN_TEXT.test(js);
}

async function passes(check: () => Promise<boolean>): Promise<boolean> {
  try {
    return await check();
  } catch {
    return false;
  }
}

export async function checkHealth(env: HealthEnv): Promise<HealthReport> {
  const [bundleSiteKey, d1, kv] = await Promise.all([
    passes(() => bundleCarriesSiteKey(env.ASSETS, env.TURNSTILE_SITE_KEY)),
    passes(async () => (await env.DB.prepare("SELECT 1 AS ok").first<{ ok: number }>())?.ok === 1),
    passes(async () => {
      await env.RATE_LIMIT.get("health:probe");
      return true;
    }),
  ]);
  const checks: HealthChecks = {
    turnstileSiteKey: isRealTurnstileSiteKey(env.TURNSTILE_SITE_KEY),
    turnstileSecret: turnstileSecretIsReal(env.TURNSTILE_SECRET),
    bundleSiteKey,
    d1,
    kv,
  };
  return { ok: Object.values(checks).every(Boolean), checks };
}

export function registerHealthRoutes(app: Hono<{ Bindings: Env }>): void {
  app.get("/api/health", async (c) => {
    const report = await checkHealth(c.env);
    c.header("cache-control", "no-store");
    return c.json(report, report.ok ? 200 : 503);
  });

  // The spend monitor's probe: 503 from the warning level up, so that the status
  // code alone raises the alert. The body is one word and never an amount.
  app.get("/api/health/spend", async (c) => {
    const state = await spendState(c.env);
    c.header("cache-control", "no-store");
    return c.json({ state }, state === "ok" ? 200 : 503);
  });
}
