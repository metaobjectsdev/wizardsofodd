/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Defined by vite.config.ts (and vitest.config.web.ts) from wrangler.jsonc vars.TURNSTILE_SITE_KEY. */
  readonly VITE_TURNSTILE_SITE_KEY: string;
}

/** Inlined at build time by vite.config.ts (and vitest.config.web.ts) from src/config/council-limits.ts. */
declare const __MAX_WIZARDS_PER_COUNCIL__: number;
