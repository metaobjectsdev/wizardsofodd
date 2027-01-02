/**
 * The most wizards one question may convene, unless the MAX_WIZARDS_PER_COUNCIL
 * var says otherwise. Shared by the Worker, which enforces it, and the SPA, which
 * stops the visitor from picking more. The SPA cannot see the var, so a deploy
 * that changes the var should change this too.
 */
export const DEFAULT_MAX_WIZARDS_PER_COUNCIL = 7;

/** Maximum silence (ms) between bytes on a streamed Anthropic call: 60 seconds. */
export const ANTHROPIC_STREAM_IDLE_TIMEOUT_MS = 60_000;

/** Whole-call time limit (ms) for an Anthropic API call (streamed or non-streamed): 3 minutes. */
export const ANTHROPIC_CALL_TIMEOUT_MS = 180_000;

/** Time limit (ms) for a Cloudflare Turnstile siteverify check: 10 seconds. */
export const TURNSTILE_TIMEOUT_MS = 10_000;
