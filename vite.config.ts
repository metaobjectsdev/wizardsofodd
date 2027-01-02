import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { experimental_readRawConfig } from "wrangler";
import { requireProductionSiteKey } from "./src/config/turnstile-keys";
import { resolveCommit, versionFile, writeVersionFile } from "./src/config/version-file";
import { MAX_WIZARDS_PER_COUNCIL } from "./src/config/council-limits";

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

// Every production build stamps public/version.json with the commit it was built
// from (`git rev-parse HEAD`); the Worker serves it with
// `Cache-Control: no-store` (src/handlers/version.ts) so the live site can always
// name its version. A throw here fails `vite build` with a plain message.
function versionFilePlugin(): Plugin {
  let outDir = fileURLToPath(new URL("./public", import.meta.url));
  return {
    name: "wizardsofodd-version-file",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      writeVersionFile(outDir, versionFile(resolveCommit(), new Date().toISOString()));
    },
  };
}

export default defineConfig(({ command }) => {
  const wranglerConfig = fileURLToPath(new URL("./wrangler.jsonc", import.meta.url));
  const configured = experimental_readRawConfig({ config: wranglerConfig }).rawConfig.vars?.TURNSTILE_SITE_KEY;
  const siteKey = typeof configured === "string" ? configured : undefined;
  if (command === "build") requireProductionSiteKey(siteKey);
  return {
    plugins: [react(), versionFilePlugin()],
    define: {
      "import.meta.env.VITE_TURNSTILE_SITE_KEY": JSON.stringify(siteKey ?? ""),
      __MAX_WIZARDS_PER_COUNCIL__: JSON.stringify(MAX_WIZARDS_PER_COUNCIL),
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
