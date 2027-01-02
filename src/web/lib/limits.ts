/**
 * Plain browser-safe council limits inlined at build time by vite.config.ts
 * (and vitest.config.web.ts) from src/config/council-limits.ts, which reads
 * them from the generated CouncilRequest schema derived from
 * metaobjects/meta-council-request.yaml. No number is restated here, and Zod
 * stays out of the browser bundle.
 */
export const MAX_WIZARDS_PER_COUNCIL: number = __MAX_WIZARDS_PER_COUNCIL__;
