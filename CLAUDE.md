# Claude Context — wizardsofodd.com

Entry point for coding-agent sessions. Skim it before working in this repo, then
read [`.metaobjects/AGENTS.md`](.metaobjects/AGENTS.md) (imported below) for the
MetaObjects working rules.

## What this is

**The Wizards of Odd** — a live public app at https://wizardsofodd.com: a council of
ten eccentric AI wizard personas (five run by default; `CouncilRequest.wizardIds`
bounds how many a visitor can seat) answers a question via Anthropic tool-calls, then a Clerk delivers a verdict,
streamed over SSE. It's also a **reference implementation of MetaObjects** — one typed
metadata spine drives the DB schema, the API types, the LLM prompts, and the SSE
protocol, with a build-time drift gate. See [`README.md`](README.md) and
[`docs/how-metaobjects-is-used.md`](docs/how-metaobjects-is-used.md).

## Tech stack

| Layer | Choice |
|---|---|
| Runtime | **Cloudflare Workers** (one Worker serves static assets + `/api/*`) |
| Framework | [Hono](https://hono.dev/) |
| Frontend | React 18 SPA (Vite) for the home route; pure-SSR React for `/c/:slug` share routes |
| LLM | Anthropic Claude API (`claude-sonnet-5-6` at `low` effort for wizards, `claude-opus-5-6` at `medium` effort for the verdict; declared as `@model`, `@effort`, `@maxTokens` on each `template.toolcall`) |
| Persistence | Cloudflare D1 + Drizzle, schema + queries driven by MetaObjects codegen (ADR-0002) |
| Spend guard / bot gate | D1 spend ledger + Workers KV switches + Cloudflare Turnstile |
| Search (optional, Lorekeeper's RAG) | a self-hosted SearXNG behind Cloudflare Access, via the `SEARCH_URL` secret; degrades gracefully if unset |
| Metadata / codegen | `@metaobjectsdev/*@1.4.0` — loader, `meta gen` (codegen), `meta verify` (drift gate) |
| Tests | Vitest via `@cloudflare/vitest-pool-workers` + jsdom |

## Layout

```
metaobjects/          the metadata SPINE (typed, durable)
  meta-*.yaml           entities (Council, CouncilTurn, SpendLedger, Limit) + value-objects (WizardOutput, payloads, …)
  abstracts/            shared abstract fields (shortSlug, the stance enums)
  prompts/              template.prompt declarations (meta-prompts-{wizards,verdict}.yaml)
  toolcalls/            template.toolcall declarations
  sse-frames/           template.streamFrame (a PROJECT-LOCAL subtype) + payload value-objects
rows/                 fixed rows for entities (`Limit.yaml` — usage and spend limits, synced via `meta migrate`)
data/                 instance data OUTSIDE the spine (loadMemory() treats metaobjects/ as metadata)
  wizards/*.yaml         the 10 wizard personas, one file each
  templates/            external Mustache prompt text (wizards/, verdict/)
codegen/generators/   OWNED composition-loaders generator (Council + its ordered turns)
src/
  index.ts              Hono Worker: council SSE endpoint, Env, Turnstile + spend gates
  council/              orchestrator.ts (convene) · prompts.ts (compose generated handles)
  codegen/              custom generators (sse-frames, structured-completion,
                        wizard-data, mustache-templates, lineage-mappers) + wizardsofodd-provider.ts
  db/                   D1 + Drizzle: client.ts, queries.ts, slug.ts, generated/
  llm/                  anthropic.ts, web-search.ts, generated/toolcalls.ts
  render/               share-page.tsx (SSR), generated/{prompts,templates}.ts
  personas/generated/   wizards.ts (page) + guild.ts (Worker, with prompt text) (generated)
  web/                  React 18 SPA — components/, hooks/, lib/
  spend/                the spend guard: limits, pricing, D1 ledger, meter, KV controls, health
  middleware/           turnstile.ts
src/**/generated/     GENERATED code — drift-gated, never hand-edited
scripts/              generate-assets.ts (local ComfyUI, one-off), generate-favicons.ts, verify-portraits.ts
docs/                 architecture.md, how-metaobjects-is-used.md, adr/, runbook.md
.claude/ .metaobjects/  the shipped agent-context (skills + AGENTS.md)
migrations/           D1 migrations (0006 on: `meta migrate --dialect d1` output; 0001-0005 predate it)
wrangler.jsonc  vite.config.ts  metaobjects.config.ts
```

## Common commands

```bash
npm install
npm run gen:db          # meta gen — regenerate all generated code from the spine
npm run demo:drift      # meta verify --templates --codegen — THE DRIFT GATE (must be green)
npm run check           # demo:drift → verify → verify:db → tsc → vitest (no regen: fails on drift)
npm run dev             # wrangler dev (needs .dev.vars with ANTHROPIC_API_KEY)
npm run build:web       # build the React SPA into public/
npm run deploy          # predeploy (check, verify:db:remote, build:web), then wrangler deploy via scripts/cf-deploy.sh (narrow deploy token)
```

See [`docs/runbook.md`](docs/runbook.md) for deploy / regen / rotate / smoke-test procedures.

## Conventions (the load-bearing ones)

- **Metadata is the spine.** To change the model, edit `metaobjects/` and run `npm run gen:db`;
  never hand-edit `src/**/generated/`. `npm run demo:drift` (and CI) must stay green.
- **Named constants for metamodel strings** — import type/subtype/attr names from
  `@metaobjectsdev/metadata`; never inline `"template"`/`"toolcall"`/etc. (see `src/codegen/`).
- **Resolving accessors, not own** (ADR-0039) — use `children()`/`attr()`, not `ownChildren()`/
  `ownAttr()`, unless a comment names the sanctioned own-only case.
- **Strict provenance** (ADR-0023) — every metadata attr must come from a registered provider;
  add project-local vocabulary in `src/codegen/wizardsofodd-provider.ts`, not ad-hoc.
- **TDD** — write the failing test first. The Vitest suite must stay green. No watch processes.
- **No `any`** — use `unknown` and narrow.
- Commit messages end with the `Co-Authored-By: Claude …` trailer.

## Pointers

1. [`README.md`](README.md) — what this is + the money shot.
2. [`docs/how-metaobjects-is-used.md`](docs/how-metaobjects-is-used.md) — the metadata tour + friction log.
3. [`docs/architecture.md`](docs/architecture.md) — request flow + contracts.
4. [`docs/adr/`](docs/adr/) — why each consequential decision was made.
5. Upstream: [metaobjects.dev](https://metaobjects.dev).

@.metaobjects/AGENTS.md
