import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { experimental_readRawConfig } from "wrangler";
import { requireProductionSiteKey } from "./src/config/turnstile-keys";

// public/styles.css is the single hand-curated stylesheet, served as a static
// asset (and linked directly by the SSR share pages in src/render/share-html.ts).
// The SPA shell links it via the absolute `<link href="/styles.css">` in
// src/web/index.html, which Vite passes through to the build output verbatim
// (absolute URLs are not resolved or bundled) — so no injection plugin is needed.
//
// Root: src/web — that's where index.html lives.
// publicDir: false — we manage public/ as the Workers static-assets dir; Vite
// shouldn't copy a separate public dir into the build output.
// outDir: ../../public — Vite emits the built shell + bundle alongside the
// hand-curated assets in public/.
// emptyOutDir: false — load-bearing. If true, Vite wipes public/ (including
// portraits, styles.css, favicons).
// rollupOptions.input: explicit so Vite can find src/web/index.html as the entry.
//
// The Turnstile site key has one source, wrangler.jsonc vars.TURNSTILE_SITE_KEY
// (the Worker reads the same var for GET /api/health). It is baked into the
// bundle as import.meta.env.VITE_TURNSTILE_SITE_KEY. `vite build` (and so
// `npm run build:web` and `npm run deploy`) throws when it is missing or a
// Cloudflare test key, because a test key in production makes every
// council request fail Turnstile verification.

export default defineConfig(({ command }) => {
  const wranglerConfig = fileURLToPath(new URL("./wrangler.jsonc", import.meta.url));
  const configured = experimental_readRawConfig({ config: wranglerConfig }).rawConfig.vars?.TURNSTILE_SITE_KEY;
  const siteKey = typeof configured === "string" ? configured : undefined;
  if (command === "build") requireProductionSiteKey(siteKey);
  return {
    plugins: [react()],
    define: {
      "import.meta.env.VITE_TURNSTILE_SITE_KEY": JSON.stringify(siteKey ?? ""),
    },
    root: "src/web",
    publicDir: false,
    build: {
      outDir: "../../public",
      emptyOutDir: false,
      rollupOptions: {
        input: "src/web/index.html",
      },
    },
  };
});
