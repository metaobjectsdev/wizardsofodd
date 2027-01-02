# 0008 — Cost defenses: Turnstile + prompt caching + IP rate limit + tighter caps

**Status:** Accepted
**Date:** 2026-05-25
**Amended:** 2026-12-24 (see [Amendment](#amendment-2026-12-24-the-spend-guard), which replaces layers 3 and 4); 2027-01-02 (see [Amendment 2](#amendment-2027-01-02-limits-as-fixed-rows), which moves the limits from `wrangler.jsonc` vars into `rows/Limit.yaml` and `CouncilRequest.wizardIds`; and [Amendment 3](#amendment-2027-01-02-claude-56-models-active-caching-and-per-model-reserves), which switches to Claude 5.6 models and derives per-model reserves from the price table)

## Context

Phase 1 shipped with three defenses: cookie-keyed per-visitor cap,
KV-backed global daily cap, and a manual `KILL_SWITCH` env var. At Sonnet
4.6 pricing the global cap pinned worst-case daily LLM spend at ~$150/day
— acceptable as a circuit breaker, terrible as a target. And the
per-visitor cap was trivially bypassable: a scripted attacker rotating
cookies could exhaust the global cap in minutes.

The site is live and public. The exposure was concrete; the fix had to
be layered (any single defense bypassable but the combination not).

## Decision

Five layered defenses, four in code + one out-of-band:

1. **Cloudflare Turnstile** in front of the form. Worker validates the
   token via CF's siteverify endpoint before any LLM call. Fails closed.
   Test-bypass via magic secret value (`TEST_BYPASS_TURNSTILE`) for
   dev/CI. CI grep guards prod against shipping with the bypass active.

2. **Anthropic prompt caching** (`cache_control: { type: "ephemeral" }`)
   on each wizard's static system prompt. The technique-loaded prompt
   dominates per-wizard input cost; caching it would cut ~65% on warm-
   cache calls. Verdict stays uncached (varies per council).

   **Caveat (2026-05-25):** current wizard prompts measure ~330-420
   tokens each, BELOW Anthropic's 1024-token minimum for cacheable
   Sonnet system blocks. The annotation is silently ignored today; the
   infrastructure activates automatically when prompts grow above
   threshold (expected during Phase B template prompt work).

3. **IP-based daily rate limit** as a sibling to the cookie-based limit.
   KV-backed counter, key = `rl:i:${day}:${sha256(ip).slice(0,16)}`,
   24h TTL. Raw IP never stored (ADR-0007 anonymous-first preserved).
   Fail-OPEN on missing `cf-connecting-ip` header (losing the header
   would block 100% of traffic).

4. **Tightened defaults** in `wrangler.jsonc`:
   - `MAX_QUESTIONS_PER_DAY`: 20 → 5
   - `GLOBAL_MAX_PER_DAY`: 2000 → 200
   - `IP_MAX_PER_DAY`: 10 (new)

5. **Anthropic console monthly budget cap** at $20 (out-of-band, set in
   Anthropic dashboard). Independent of any Worker code path — absorbs
   even total code-side failure.

## Consequences

**+** Worst-case daily LLM spend: $15/day theoretical ceiling today
(no effective caching), $5/day target once caching activates,
$20/month absolute (console cap). 10× reduction in exposure even
in the worst case.

**+** Scripted attacks defeated cheaply (Turnstile rejects before any
LLM call). Brute-force gets diminishing returns: the more they try, the
more cache hits we get on the wizard prompts → cheaper each call (once
prompts cross threshold).

**+** No measurable UX impact: Turnstile is invisible for most humans;
5 questions/visitor/day exceeds typical use; 10/IP/day survives normal
multi-person households on the same NAT.

**+** Privacy preserved: hashed IPs (16-hex SHA-256, 24h TTL).
ADR-0007's anonymous-first stance intact.

**+** Reversible: every cap is a `wrangler.jsonc` var; loosening is
a one-line change.

**-** Turnstile is another vendor surface that can break. CF is already
our edge, so blast radius is bounded.

**-** New env shape: `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET`,
`IP_MAX_PER_DAY`. One-time setup per environment, documented in runbook.

**-** Per-wizard system prompt is sent as a 1-element block array
instead of a string. Backward-compatible at the type level; non-trivial
orchestrator change. Covered by tests.

**-** Anthropic prompt-caching is model-version-coupled. Future
model-bumps must verify caching still works on the target model.

**-** Today, prompt caching delivers zero savings (sub-threshold).
Infrastructure investment now pays off once prompts grow.

## Alternatives we ruled out

- **hCaptcha / reCAPTCHA** — Turnstile is free, privacy-respecting, and
  in-network. No second vendor needed.
- **Edge firewall rule** (block by IP at CF) — loses observability;
  Worker-side gives uniform error messages and easy threshold tuning.
- **Replace cookie limit with IP-only** — multi-person households on NAT
  would be punished. Keep both.
- **Automated spend-monitor + auto-killswitch** — Anthropic console hard
  cap covers it for ~2 min of work vs ~1 hour of Cron + Admin API code.
- **Expand wizard prompts now to activate caching** — would be prompt
  engineering work outside the cost-defense scope. Deferred to Phase B
  when template prompts naturally cross the threshold.

## Amendment (2026-12-24): the spend guard

The limits above counted questions, not dollars, and counted them in KV, where
simultaneous requests can each read the same count and all get through. The Worker now
enforces dollar limits itself, and every limit that must hold under concurrency lives
in D1.

The limits are declared once — see [`rows/Limit.yaml`](../../rows/Limit.yaml) for the nine usage and spend limits (with their warning levels and refusal messages) and [`metaobjects/meta-council-request.yaml`](../../metaobjects/meta-council-request.yaml) (`CouncilRequest.wizardIds`) for the maximum wizards per question:

| Limit | Declared in |
|---|---|
| Site spend per UTC day / month (and `warnAt` levels) | `rows/Limit.yaml` (`moneyPerDay`, `moneyPerMonth`) |
| Spend per address and per visitor, per UTC day | `rows/Limit.yaml` (`moneyPerAddress`, `moneyPerVisitor`) |
| Site spend in any rolling 60 minutes | `rows/Limit.yaml` (`moneyPerHour`) |
| Questions per UTC day: site / address / visitor | `rows/Limit.yaml` (`questionsPerDay`, `questionsPerAddress`, `questionsPerVisitor`) |
| Wizards per question | `metaobjects/meta-council-request.yaml` (`CouncilRequest.wizardIds` `validator.array`) |
| Failed Turnstile challenges per address per UTC day | `rows/Limit.yaml` (`turnstileFailuresPerAddress`) |

- **Reserve, then settle.** One conditional `UPDATE` on `spend_ledger` admits a council
  against every limit and reserves its worst-case cost, or changes nothing. Each LLM
  response's `usage` is priced and moved from reserved to spent. A call whose cost
  cannot be known is charged its full reservation.
- **The site caps are hard; the per-source cap can be overshot** by about one council,
  because a source is refused only once it has reached the cap.
- **Automatic cutoff.** An address or visitor that reaches its spend cap is refused until
  UTC midnight, by the ledger alone, because a family or office can share one address. An
  address that reaches its Turnstile failures is blocked for seven days (`blk:i:<hash>`).
  Passing the burst cap closes the site until the next UTC midnight (`ctl:trip`).
- **Manual cutoff.** `scripts/kill-switch.sh on` sets `ctl:kill` without a deploy. The
  `KILL_SWITCH` var still works and needs one.
- **Everything fails closed**, including a missing `cf-connecting-ip` header (layer 3
  used to let it through) and a missing or invalid limit row in `usage_limit`, which
  refuses new questions with the closed-Guild message (never "no limit").
- **Alerting.** `GET /api/health/spend` answers 503 from the warning level up, and 503
  `{"state":"fault"}` if a limit row or warning threshold (`warnAt`) is missing or invalid.

**Costs accepted.** People behind one address share its limits and its block. The
truncated address hash is now kept on each council (`ip_hash`), not only for a day; it
is unsalted, so it is a pseudonym and not anonymous. A Worker that dies mid-council
leaves its reservation held until the day ends, which errs towards spending less.

The provider-side monthly limit (layer 5) stays as the backstop outside this code.

## Amendment (2027-01-02): limits as fixed rows

Keeping each limit as a `wrangler.jsonc` var duplicated every number across `wrangler.jsonc`,
`src/spend/limits.ts` defaults, `src/index.ts`, `src/config/council-limits.ts`, requirements,
and documentation. Each limit is now declared once:

- The nine usage and spend limits are fixed rows of the `Limit` entity
  (`metaobjects/meta-limit.yaml`, table `usage_limit`), authored in `rows/Limit.yaml`,
  migrated by `meta migrate --dialect d1`, and drift-checked against D1 by
  `meta verify --dialect d1`. Each row carries its `max`, optional `warnAt`, and refusal
  `message`. `readLimits` checks `counts`, `appliesTo`, and `per` against what the code
  enforces; on any mismatch or missing row, new questions get the closed-Guild message. Missing `warnAt`
  leaves the site open and makes `/api/health/spend` report `fault` (503).
- The maximum number of wizards per question is declared once as `validator.array` on
  `CouncilRequest.wizardIds` (`metaobjects/meta-council-request.yaml`) and read by both
  the Worker and the SPA from the generated schema.
- Only `KILL_SWITCH` stays in `wrangler.jsonc`, so the emergency stop continues to work
  even when D1 cannot be read.
- Technical timeouts (Anthropic stream idle, Anthropic whole-call, Turnstile verify,
  and the detached-council budget and wizard-start margin for disconnected visitors)
  stay in `src/config/council-limits.ts`. A visitor who disconnects mid-council keeps
  running inside `waitUntil` under the same `budget.mayCall` checks and counters,
  stopping safely before Cloudflare's 30-second `waitUntil` ceiling so every billed
  call (including an aborted one at worst-case reserve) settles and its remaining
  reservation is released.

## Amendment (2027-01-02): Claude 5.6 models, active caching, and per-model reserves

Wizards now run on `claude-sonnet-5-6` (`effort: low`) and the Clerk's verdict runs on `claude-opus-5-6` (`effort: medium`), with each call's `@model`, `@effort`, and `@maxTokens` declared once in `metaobjects/toolcalls/`. `claude-sonnet-4-6` stays in `src/spend/pricing.ts` for rollback.

- **Prompt caching is now active.** Claude 5.6 lowered the minimum cacheable prefix from 1,024 tokens to 512 tokens and bills cache reads at 0.05× base input ($0.10/MTok on Sonnet 5.6, $0.20/MTok on Opus 5.6). Each wizard's tool schema + system prompt (~1.3k tokens) now caches automatically on the first call and hits cache on subsequent councils within 5 minutes — superseding the 2026-05-25 sub-threshold caveat above.
- **Per-model worst-case reserves.** Instead of one hardcoded attempt reserve, `src/spend/limits.ts` derives each call's reserve from `src/spend/pricing.ts` and the toolcall's declared `@maxTokens` (about 3¢ per Sonnet 5.6 wizard attempt and 6¢ per Opus 5.6 verdict attempt). Any model missing from the price table fails codegen and tests instead of booking a guess.
- **All dollar and count limits stay unchanged** — declared once in [`rows/Limit.yaml`](../../rows/Limit.yaml) and `CouncilRequest.wizardIds` in [`metaobjects/meta-council-request.yaml`](../../metaobjects/meta-council-request.yaml).
