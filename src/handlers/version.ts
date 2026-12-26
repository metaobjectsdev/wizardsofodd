import type { Hono } from "hono";
import type { Env } from "../index";

// GET /version.json — the build stamp written by `npm run build:web`
// (src/config/version-file.ts), served with `Cache-Control: no-store` so a
// deploy is visible at once. The path goes through the Worker (wrangler.jsonc
// run_worker_first) because static assets alone cannot set that header; without
// the Worker in front, a missing file would fall through to the SPA's index.html.

// Any origin works for the ASSETS binding; only the path is used.
const ASSET_ORIGIN = "https://assets.invalid";

/**
 * The version.json response: the built file's bytes with `no-store`, or a 404
 * when the deployed assets never got one (an asset dir older than the stamp).
 */
export async function readVersion(env: Pick<Env, "ASSETS">): Promise<Response> {
  const upstream = await env.ASSETS.fetch(new Request(`${ASSET_ORIGIN}/version.json`));
  if (!upstream.ok) {
    return new Response(JSON.stringify({ error: "version.json has not been deployed yet." }), {
      status: 404,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  }
  const headers = new Headers({
    "content-type": upstream.headers.get("content-type") ?? "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  return new Response(upstream.body, { status: 200, headers });
}

export function registerVersionRoutes(app: Hono<{ Bindings: Env }>): void {
  app.get("/version.json", async (c) => readVersion(c.env));
}