import { describe, it, expect } from "vitest";
import { env, SELF } from "cloudflare:test";

// In production Cloudflare Workers, static assets (configured in wrangler.jsonc)
// handle everything outside `run_worker_first` (`/api/*`, `/c/*`, `/timers`, `/timers/page`, `/version.json`).
// In @cloudflare/vitest-pool-workers, `env.ASSETS.fetch` exercises that exact
// Wrangler static-asset router (including `not_found_handling: "404-page"`),
// while `SELF.fetch` exercises the Hono Worker routes directly.

describe("Site static routes, metadata and 404 handling", () => {
  it("serves the home page at / with description and full-URL share image", async () => {
    const res = await env.ASSETS.fetch("https://wizardsofodd.com/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/html/);
    const html = await res.text();
    expect(html).toMatch(/<meta\s+name="description"\s+content="[^"]+"/);
    expect(html).toMatch(/<meta\s+property="og:description"\s+content="[^"]+"/);
    const ogImage = /<meta\s+property="og:image"\s+content="(https:\/\/wizardsofodd\.com\/[^"]+)"/.exec(html);
    expect(ogImage).not.toBeNull();
    // Confirm the declared share image is a real asset served by the site.
    const imgRes = await env.ASSETS.fetch(ogImage![1]!);
    expect(imgRes.status).toBe(200);
  });

  it("serves /robots.txt as plain text allowing visits", async () => {
    const res = await env.ASSETS.fetch("https://wizardsofodd.com/robots.txt");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/plain/);
    const body = await res.text();
    expect(body).toContain("User-agent: *");
    expect(body).toContain("Allow: /");
    expect(body).not.toContain("<!doctype html>");
  });

  it("answers 404 with a friendly HTML page for unknown addresses", async () => {
    for (const path of ["/does-not-exist", "/some/unknown/path"]) {
      const res = await env.ASSETS.fetch(`https://wizardsofodd.com${path}`);
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toMatch(/text\/html/);
      const html = await res.text();
      expect(html).toContain("404");
      expect(html).toContain('href="/"');
      expect(html).not.toContain('<div id="root"></div>');
    }
  });

  it.each([
    ["a malformed share slug", "/c/bad!"],
    ["an unknown share slug", "/c/nonexist"],
    ["an unmatched share path", "/c/a/b"],
  ])("answers %s with the friendly 404 page from the Worker", async (_case, path) => {
    const res = await SELF.fetch(`https://wizardsofodd.com${path}`);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toMatch(/text\/html/);
    expect(await res.text()).toContain('href="/"');
  });

  it("keeps the share data address answering 404 in plain text", async () => {
    const res = await SELF.fetch("https://wizardsofodd.com/c/nojson00.json");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toMatch(/text\/plain/);
    expect(await res.text()).toBe("Not found");
  });

  it("keeps existing static and worker routes working", async () => {
    const css = await env.ASSETS.fetch("https://wizardsofodd.com/styles.css");
    expect(css.status).toBe(200);
    const version = await SELF.fetch("https://wizardsofodd.com/version.json");
    expect(version.status).toBe(200);
  });
});
