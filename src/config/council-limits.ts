import { CouncilRequestInsertSchema } from "../db/generated/CouncilRequest";

/**
 * The most wizards one question may convene — declared once on
 * CouncilRequest.wizardIds (metaobjects/meta-council-request.yaml). The Worker
 * reads this directly; vite.config.ts / vitest.config.web.ts inline the plain
 * number into the SPA at build time (src/web/lib/limits.ts) so Zod never enters
 * the browser bundle.
 */
const maxWizards = CouncilRequestInsertSchema.shape.wizardIds.unwrap()._def.maxLength?.value;
if (maxWizards === undefined) throw new Error("CouncilRequest.wizardIds must declare a validator.array max");
export const MAX_WIZARDS_PER_COUNCIL: number = maxWizards;

/** How often (ms) the council SSE stream sends a `: waiting` comment line during silent waits. */
export const SSE_KEEPALIVE_MS = 5_000;

/** Maximum silence (ms) between bytes on a streamed Anthropic call: 60 seconds. */
export const ANTHROPIC_STREAM_IDLE_TIMEOUT_MS = 60_000;

/** Whole-call time limit (ms) for an Anthropic API call (streamed or non-streamed): 3 minutes. */
export const ANTHROPIC_CALL_TIMEOUT_MS = 180_000;

/** Time limit (ms) for a Cloudflare Turnstile siteverify check: 10 seconds. */
export const TURNSTILE_TIMEOUT_MS = 10_000;
