# Architecture

System overview and request flows. For the *why* behind each decision, see
[`adr/`](./adr/); for how the MetaObjects spine drives the code, see
[how-metaobjects-is-used.md](./how-metaobjects-is-used.md).

## One Worker, three surfaces

A single Cloudflare Worker handles everything:

```
        ┌──────────────────────────────────────────────────────────┐
        │                  wizardsofodd.com                        │
        │              (Cloudflare Worker: wizardsofodd)           │
        ├──────────────────────────────────────────────────────────┤
        │                                                          │
        │   ┌─────────────────┐    ┌──────────────────────────┐    │
        │   │ Static assets   │    │  Hono app (src/index.ts) │    │
        │   │ (Vite build +   │    │                          │    │
        │   │  public/)       │    │  GET  /api/health        │    │
        │   │ • index.html    │    │  GET  /api/health/spend  │    │
        │   │ • SPA bundle    │    │  POST /api/council  (SSE)│    │
        │   │ • styles.css    │    │  GET  /c/:slug  (SSR)    │    │
        │   │ • portraits/    │    │  GET  /c/:slug.json      │    │
        │   │                 │    │  GET  /timers            │    │
        │   │                 │    │  GET  /timers/page       │    │
        │   │                 │    │  GET  /version.json      │    │
        │   └─────────────────┘    └──────────────────────────┘    │
        │           ▲                          │                   │
        │           │                          ▼                   │
        │   ┌─ run_worker_first ──────────────────────────────┐    │
        │   │  Routes /api/*, /c/*, /timers, /timers/page     │    │
        │   │  and /version.json to the Worker first;         │    │
        │   │  everything else is static; unknown paths       │    │
        │   │  return 404 (404.html).                         │    │
        │   └────────────────────────────────────────────────┘    │
        │                                                          │
        │     Bindings:                                            │
        │       ASSETS      Fetcher    (static-asset binding)      │
        │       RATE_LIMIT  KVNamespace (switches + block list)    │
        │       DB          D1Database  (councils, council_turns,  │
        │                   spend_ledger, usage_limit)             │
        │     Vars:                                                │
        │       KILL_SWITCH, TURNSTILE_SITE_KEY (the count and     │
        │       dollar limits live in usage_limit; see ADR-0008)   │
        │     Secrets:                                             │
        │       ANTHROPIC_API_KEY, TURNSTILE_SECRET                │
        │       SEARCH_URL (optional)                              │
        │       CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET       │
        │       SEARCH_API_TOKEN (optional)                        │
        │       TIMERS_KEY (optional)                              │
        │                                                          │
        └─────────────────────┬────────────────────────────────────┘
                              │
                              │ (one search call, in the background of the wizard loop)
                              ▼
                  ┌───────────────────────┐
                  │ searxng.example.com    │
                  │ (SearXNG via CF       │
                  │  Access service       │
                  │  token)               │
                  └───────────────────────┘
                              │
                              ▼  (1 LLM call per selected wizard + 1 verdict)
                  ┌───────────────────────┐
                  │ Anthropic Messages API │
                  └───────────────────────┘
```

## Request flow: POST /api/council

1. **Validate** — empty/whitespace question → 400. `length > 600` → 400.
   More wizards than `CouncilRequest.wizardIds` allows → 400.
2. **Gates** — each refuses with a 429 and an in-character message, cheapest first:
   the site is open (kill switch, burst trip); the request carries
   `cf-connecting-ip` and its hash is not on the block list; Turnstile passes.
3. **Admission** — identify the visitor by the `woo_vid` cookie, minting one if
   absent (it is set on the ledger's 429 and on the streaming 200), then admit the
   council with one conditional D1 `UPDATE` that checks every count and dollar limit
   and reserves the council's worst-case cost (`src/spend/ledger.ts`). As calls
   finish, the meter moves their priced `usage` from reserved to spent and ends the
   council early if a cap is reached. See [ADR-0008](./adr/0008-cost-defenses.md).
4. **Begin SSE stream** — `text/event-stream`, no cache. While a wait is silent
   (search, a wizard, or the verdict), the stream sends a `: waiting` comment line
   about every 5 seconds; it carries no frame.
5. **Search in the background** — one `SearchResult[]` fetch from `searxng.example.com`
   (with CF Access service-token headers, plus a Bearer token when `SEARCH_API_TOKEN` is
   set) starts at once and runs alongside the wizard loop. Three-second timeout; failure
   is logged and returns `[]` gracefully. A wizard marked `usesSearch` (The Lorekeeper)
   waits for it before speaking; every other wizard starts immediately and receives the
   sources once the search has settled. See [ADR-0004](./adr/0004-searxng-via-cf-access.md).
6. **Wizard loop (one iteration per selected wizard — 5 by default of a 10-persona roster)** — for each persona:
   - Build system prompt (`buildWizardSystem`): identity + voice +
     bickers-with + the wizard's structured cognitive technique block + refusal
     style.
   - Build user message (`buildWizardMessages`): the question + each prior
     wizard's reply (so wizards can react to each other) + the shared sources
     block (so any wizard can cite real URLs, not just Lorekeeper).
   - Call `callEmitWizardTake()` (generated from the `emitWizardTake` toolcall, which
     declares the model id, effort and `max_tokens`) against Anthropic as a streamed call with
     fine-grained tool streaming on. Text the model writes is sent as `event: wizard_delta`
     frames (`wizardDeltaFrame`) before the answer is checked. Per-wizard try/catch: on
     success, emit `event: wizard` SSE frame with the checked answer (it replaces the
     streamed text) and push the turn into `prior`; on throw, emit `event: error` with an
     in-character "lost in thought" message (the streamed text is cleared) and skip pushing.
     Cut-off or invalid tool JSON counts as a malformed reply and is retried once.
7. **Verdict synthesis** — `buildVerdictSystem` instructs the Clerk to follow a
   4-point structure: **Convergence → Real disagreements → Relevance weighting →
   Calibrated confidence** (with explicit `High confidence: <x>` / `Open
   question: <y>` closing lines). On throw, emit a graceful fallback verdict.
8. **Close (and detached continuation)** — emit `event: done`, close the stream.
   If the visitor disconnects mid-stream (for example, their phone locks), the
   Worker keeps running inside `ctx.waitUntil` under one detached end time
   (`DETACHED_COUNCIL_TIMEOUT_MS` = 25s, safely before Cloudflare's 30s
   `waitUntil` limit). While at least `DETACHED_WIZARD_MIN_REMAINING_MS` (15s)
   remains, the next wizard speaks under the same `budget.mayCall` checks; when
   less remains, no new wizard starts and the Clerk writes the verdict from the
   answers already persisted (or uses the existing "nobody answered" ending if
   none exist). Any call still running at the 25s end time is aborted by the
   Worker, billed at its worst-case attempt reserve, and the council closes as
   `error` with its kept turns preserved and its remaining reservation released.
   Nothing changes while the visitor stays connected.

As the stream proceeds, the orchestrator writes an `insertCouncil` row, then
`recordWizardTurn` per wizard, and `finalizeCouncil` after the verdict — all
into D1 via Drizzle. The opening SSE frame carries the freshly minted slug so
the client can render a "Share this council" affordance from turn 1.

## Request flow: GET /c/:slug

Pure-SSR React. The Worker reads `councils` + `council_turns` from D1, hands
them to `renderShareSync` (a React 18 server render to string), and returns
HTML with no client hydration. Same `WizardCard` / `VerdictCard` components
the live SPA uses, so the offline-share view stays byte-identical to the
streaming one. `GET /c/:slug.json` exposes the same data as JSON for tooling:
the council's public `SharedCouncil` view (no visitor id) and each turn's public
`SharedTurn` view (no council id, ordinal or round). Every declared field is
always present, a NULL column as `null`.

## Request flow: GET /, GET /api/health, GET /api/health/spend and GET /version.json

`/` serves the Vite-built SPA shell from static assets. `GET /api/health` is a
readiness probe for an external monitor (`src/handlers/health.ts`): no LLM call and
no Turnstile call. It checks that `TURNSTILE_SITE_KEY` is set and is not a Cloudflare
test key, that `TURNSTILE_SECRET` is set and is not the test bypass or a Cloudflare test
secret, that the served JS bundle carries that site key and no test site key, and that
D1 and KV answer. It returns 200 with
`{"ok":true,"checks":{...}}`, or 503 with the failing check set to `false`.

`GET /api/health/spend` is the spend monitor's probe: `200 {"state":"ok"}`, or 503 with
`warn`, `capped`, `fault`, `killed` or `tripped`. It never states an amount.

`GET /version.json` serves the build stamp that `vite build` writes to `public/version.json`
(`src/handlers/version.ts`, `src/config/version-file.ts`). It is answered by the Worker, not by
static assets, so it can send `Cache-Control: no-store`.

`GET /timers` and `GET /timers/page` mount the shipped MetaObjects call-timers read address
and timings page (`@metaobjectsdev/runtime-ts/hono`). Both stay unregistered (404) when the
`TIMERS_KEY` Worker secret is unset or empty; when set, `GET /timers` requires
`Authorization: Bearer <TIMERS_KEY>` (answering 404 otherwise) and `GET /timers/page` serves
the self-contained key-entry page with its own strict SHA-256 CSP. See
[runbook § Call timings](./runbook.md#call-timings).

## Frontend (src/web/)

React 18 SPA, Vite-bundled, single-route (`App.tsx` renders `HomePage` directly;
`/c/:slug` is SSR in the Worker):

- `useCouncilStream` hook reads SSE frames from `POST /api/council`, parses
  them via `parseSseStream` (handles partial frames buffered across chunk
  boundaries, ignores `: waiting` comment lines, skips unparseable frames without
  aborting), narrows each to the generated `CouncilFrame` union with
  `toCouncilFrame` (dropping events this build doesn't declare), and reduces a
  council state machine. If the stream ends without `done` or goes silent, the hook
  polls the saved council by slug instead of starting another one; the timing
  constants are declared in `src/web/hooks/useCouncilStream.ts`.
- `WizardCard` and `VerdictCard` render the structured payload directly
  from the codegen'd `WizardOutput` / `VerdictOutput` types — `renderMarkdownLite`
  escape-then-render still handles wizard prose (no XSS surface).
- A "Meet the Guild" gallery shows all 10 wizards as toggle buttons so the
  visitor can choose who answers before submitting.
- Same components mount in `src/render/share-page.tsx` for SSR `/c/:slug`.

## Persona model

Everything about one wizard is in `data/wizards/<id>.yaml`, checked against the `Wizard`
value object ([`metaobjects/meta-wizard.yaml`](../metaobjects/meta-wizard.yaml)):
- Identity: `id`, `name`, `title`, and `mastery`, what they are expert in
- Personality: `quirk`, `voice`, `refusal`, `bickersWith[]`
- **Cognitive technique**: `technique` (its name) and `method` (the instructions), which
  give each wizard a real reasoning approach (pre-mortem / inversion / RAG /
  historical-pattern / decomposition+calibration). See
  [ADR-0005](./adr/0005-wizard-talents.md).
- On the page: `techniqueBlurb`, `thinkingLine`

One system prompt and one user prompt (`data/templates/wizards/`) serve every wizard. The
`wizardData` generator writes two lists: `WIZARDS` (`src/personas/generated/wizards.ts`),
which the browser loads, and `GUILD` (`guild.ts`), the same wizards plus the text written
for the model, which only the Worker loads. See `docs/runbook.md` § "Adding a wizard".

## Search architecture (Lorekeeper's RAG)

A single search starts in the background alongside the wizard loop. Any wizard
marked `usesSearch` (The Lorekeeper) waits for it before speaking; other wizards
start immediately and receive the `SearchResult[]` once it settles. Lorekeeper's persona
instructions mandate that he cite the sources by URL; other wizards may cite
if their technique benefits (and frequently do — e.g., Ozzimandias names real
historical parallels). See [ADR-0004](./adr/0004-searxng-via-cf-access.md).

## Graceful degradation

| Failure | Behaviour |
|---|---|
| Anthropic API call for one wizard fails | That wizard emits an in-character error event; council continues; verdict still attempted |
| Verdict call fails | Generic "the wizards wandered off to argue" fallback verdict |
| Search call fails / times out | Empty `SearchResult[]` returned; wizards proceed; Lorekeeper's prompt lampshades "my tower's library is unreachable today" |
| A gate or limit refuses | 429 with in-character message; no council row, no LLM call |
| A spend cap is reached mid-council | No further LLM call; the council closes with a fixed, unpaid verdict |
| Visitor disconnects mid-council | Worker continues in `waitUntil` for up to 25s (safely under Cloudflare's 30s limit) under the same spend limits: runs remaining wizards while ≥15s remain, then hands kept answers to the Clerk (or uses the "nobody answered" ending); aborts any call still running at 25s, books worst-case cost, marks `error`, and releases the remaining reservation |
| The limit rows cannot be read from D1 (including D1 being down) | 429 with the closed-Guild message; no LLM call |
| KV unavailable, or a later D1 step fails before the council opens | The question is refused with a 500; no LLM call |

## Out of scope (current cut)

- User accounts / login
- Per-question generated images (Phase 3 — designed, not built)
- Real per-visitor memory across visits (Phase 4 — needs Draagon)
- Inter-wizard belief reconciliation beyond what the verdict captures (Phase 4)
