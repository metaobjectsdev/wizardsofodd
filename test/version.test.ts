import { SELF } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import { readVersion } from "../src/handlers/version";
import type { Env } from "../src/index";

// GET /version.json is the build stamp (src/config/version-file.ts) served with
// `Cache-Control: no-store`, so a deploy is visible at once. The pool serves the
// committed public/ build, so the SELF test reads the real file; the unit tests
// pin the pass-through and the missing-file case without depending on the disk.

const STAMP = { commit: "a".repeat(40), builtAt: "2026-12-25T00:00:00.000Z" };

function envWithAssets(response: Response): Pick<Env, "ASSETS"> {
  const stub = { fetch: async () => response } as unknown as Fetcher;
  return { ASSETS: stub };
}

describe("readVersion", () => {
  it("passes the built file through with cache-control no-store", async () => {
    const upstream = new Response(JSON.stringify(STAMP), {
      headers: { "content-type": "application/json" },
    });
    const res = await readVersion(envWithAssets(upstream));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual(STAMP);
  });

  it("answers 404 when the deployed assets never got a version.json", async () => {
    // With single-page-application fallback, a missing file would otherwise be
    // the homepage HTML with a 200 — the Worker answers before that can happen.
    const res = await readVersion(envWithAssets(new Response("<!doctype html>", { status: 404 })));
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});

describe("GET /version.json", () => {
  it("serves the committed build stamp with cache-control no-store", async () => {
    const res = await SELF.fetch("https://wizardsofodd.com/version.json");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { commit: string; builtAt: string };
    expect(body.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(body.builtAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(Object.keys(body).sort()).toEqual(["builtAt", "commit"]);
  });
});