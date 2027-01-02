# The Wizards of Odd

A live AI app where **renaming one YAML field fails the database schema, the API
types, and the LLM prompts — in CI.**

**[Play it live → wizardsofodd.com](https://wizardsofodd.com)** · a "council" of ten
eccentric wizard personas answers your question via Anthropic tool-calls, argues,
and a Clerk delivers a verdict — streamed over SSE. ("Wizards of *Odd*" = weird, not
gambling odds.)

It's also a **reference implementation of [MetaObjects](https://metaobjects.dev)** —
a real, deployed adopter, open so you can see the pattern used in anger instead of a
quickstart. One typed-metadata spine drives every generated surface, and a drift gate
keeps them from silently diverging.

---

## Why this repo exists

MetaObjects treats **typed metadata as the durable spine** and generated code as the
disposable artifact. This app is a working proof: **one spine → many outputs, one gate.**

| Metadata (`metaobjects/`, `data/`) | Generator | Generated artifact | Consumed by |
|---|---|---|---|
| `object.entity` (Council, CouncilTurn, SpendLedger, Limit) — `source.rdb`, identity, `field.enum`, `field.object`, `relationship.composition`, fixed rows (`rows/Limit.yaml`) | `entityFile`, `namesFile`, `barrel` (shipped) / `compositionLoaders` (owned) / `meta migrate` | Drizzle D1 tables + Zod + physical name constants + `findCouncilWithTurns` (`src/db/generated/`) + D1 migrations and fixed-row sync | `src/db/queries.ts`, `src/spend/`, share routes |
| field-level `extends: <Source>.<field>` lineage | `lineageMappers` (custom) | typed copies between `WizardOutput` and its descendants, and the public `SharedCouncil` view of a council row (`src/db/generated/*.lineage.ts`) | persistence, share page + JSON, prompt payloads |
| `object.value` payloads + `template.prompt` | `promptRender` (shipped) | typed render handles (`src/render/generated/prompts.ts`) | `src/council/prompts.ts` |
| Mustache text (`data/templates/`) | `mustacheTemplates` (custom) | inlined template map + its `templateProvider` (`src/render/generated/templates.ts`) | every render call |
| `template.toolcall` (with `@model`, `@effort`, `@maxTokens`) | `structuredCompletion` (custom) | Anthropic `tool_use` wrappers carrying the model id, effort and token budget + retry/fallback ladder (`src/llm/generated/toolcalls.ts`) | orchestrator |
| `template.streamFrame` (a **project-local subtype**) | `sseFrames` (custom) | `CouncilFrame` discriminated union + `encodeCouncilFrame` / `toCouncilFrame` (`src/web/generated/council-frames.ts`) | orchestrator, Worker **and** React reducer |
| Wizard instance data (`data/wizards/`) | `wizardData` (custom) | typed roster, with the text written for the model in a file of its own that the browser never loads (`src/personas/generated/`) | orchestrator + gallery |
| model schema + `requirement.functional` ledger | `agentDocsFile`, `docsSiteFile` (shipped) | coding-agent schema & requirements pages (`docs/generated/agent/`) + browsable explorer site (`docs/generated/site/`, git-ignored build output) | coding agents (`.metaobjects/AGENTS.md`) + metaobjects.dev |

The wiring is one file: [`metaobjects.config.ts`](metaobjects.config.ts). Every generator
writes to a named **target** so `meta verify --codegen` diffs the *entire* generated
surface — nothing escapes the gate.

## The money shot — rename one field, watch the prompts and codegen fail

The whole point of a metadata spine is that the model and everything built from it
**cannot silently drift apart**, and the part no compiler covers is the prompt text.
Both the wizard user prompt (`data/templates/wizards/user.mustache`) and the Clerk's verdict
prompt (`data/templates/verdict/user.mustache`) bind `{{takeMarkdown}}` on `TurnLens` to show
each earlier wizard's reply.

Prove it offline on `main`, in under five minutes:

```bash
git clone https://github.com/metaobjectsdev/wizardsofodd.git
cd wizardsofodd
npm ci
```

Change one word in `metaobjects/meta-turn-lens.yaml` — rename `name: takeMarkdown` to
`name: body` — then run `npm run demo:drift`:

```
> demo:drift
> meta verify --templates --codegen --prompts data/templates

meta: [verdictUser] (prompt) ERR_VAR_NOT_ON_PAYLOAD: takeMarkdown (data/templates/verdict/user.mustache:5)
meta: [wizardUser] (prompt) ERR_VAR_NOT_ON_PAYLOAD: takeMarkdown (data/templates/wizards/user.mustache:8)
meta: meta verify — 2 drift error(s) across 4 template(s).
meta verify — 9 generated documentation page(s) are git-ignored and were not checked.
meta: meta verify — codegen drift (3 file(s) differ from a fresh regen):
meta:   ~ src/db/generated/TurnLens.lineage.ts (committed content differs from a fresh regen)
meta:   ~ src/db/generated/TurnLens.ts (committed content differs from a fresh regen)
meta:   ~ src/render/generated/prompts.ts (committed content differs from a fresh regen)
meta: Run 'meta gen' to regenerate, then commit the result.
```

(The command also prints advisory summaries for the requirement ledger and authoring lint,
then exits non-zero because of the errors above.)

### What `tsc` catches vs. what only MetaObjects catches

- **`npx tsc -b` catches TypeScript call-site mismatches — and only after you regenerate.**
  Before you run `npm run gen:db`, `tsc` compiles the old committed `.ts` files and passes
  with zero errors. Even *after* `npm run gen:db`, `npx tsc -b` **still exits 0** for this
  rename: `TurnLens.lineage.ts` regenerates the `WizardOutput → TurnLens` mapper to fill
  `body`, and the prompt helper passes the `TurnLens` object straight to Mustache. (For a
  field read or constructed directly in hand-written TypeScript, like `WizardUserPayload.question`,
  `tsc` catches those TypeScript call sites once regenerated — and goes green again as soon
  as you update them, even if the `.mustache` file is still broken.)
- **`tsc` never catches prompt drift or stale generated code; `meta verify` (`npm run demo:drift`)
  does:**
  1. **Prompt template drift (`--templates`)** — `tsc` never reads `.mustache` files. Both
     `verdict/user.mustache:5` and `wizards/user.mustache:8` still bind `{{takeMarkdown}}`
     and would silently render blank prior takes in production; `meta verify` stops the build
     with `ERR_VAR_NOT_ON_PAYLOAD`, even after `npm run gen:db`.
  2. **Codegen drift (`--codegen`)** — `meta verify` regenerates every target into a temp
     directory and diffs the committed tree, catching the three stale files across two targets
     (`TurnLens.ts`, `TurnLens.lineage.ts`, `prompts.ts`) before `npm run gen:db` is run.
  The tests notice the blank prior takes after regeneration, but only for the prompts they
  render; `meta verify` names the template, variable and line before any regeneration.
  (Separately, `npm run verify:db` runs `meta verify --dialect d1` to catch database schema
  and fixed-row drift that `tsc` never sees either.)

The CI workflow ([`.github/workflows/meta-verify.yml`](.github/workflows/meta-verify.yml))
runs `npm run demo:drift`, `npm run verify:db`, `npx tsc -b`, `npm run build:web`, and
`npm test` on every PR.

> This repo *is* the demo, so the drift gate is held to its own standard: an earlier
> version routed four generated files outside the checked directories via `../../` path
> escapes, so a breaking wire-format change passed the gate clean. Fixed by putting every
> generator on a named target — see the git history and `docs/how-metaobjects-is-used.md`.

## The four MetaObjects pillars, as exercised here

- **Codegen** — Drizzle/D1 + Zod + typed finders, typed prompt payloads + render handles,
  Anthropic tool-call wrappers, and the SSE frame union, all from the spine.
- **Runtime metadata** — the wizard roster is generated from `data/wizards/` data and drives
  the council loop + the "Meet the Guild" gallery; add a persona, no orchestrator edit.
- **Drift detection** — `meta verify` (templates **and** codegen) on every PR + `npm run demo:drift`.
- **Prompt construction** — typed payload value-objects, external Mustache text resolved by a
  provider, a byte-exact snapshot test, and `tool_use` output parsed with a retry/fallback ladder.

This is the **TypeScript** port used end-to-end; MetaObjects' cross-language conformance
(the "one model, many languages" claim) lives upstream at metaobjects.dev. Here the story is
**one model, many outputs**: a single YAML spine → a database, an API's types, LLM prompts,
and an SSE protocol.

## It's a standard, not a framework — extend the metamodel

[`src/codegen/wizardsofodd-provider.ts`](src/codegen/wizardsofodd-provider.ts) is a consumer
registering its own vocabulary, strict-provenance-clean (ADR-0023):

- a **project-local `template.streamFrame` subtype** (the SSE envelope — MetaObjects core has
  no such concept), and
- three attrs **added to** the core `template.toolcall` subtype: `@retryReminder` and
  `@effort` (Anthropic-specific) plus `@model` (target model id), with the structured
  fallback payload riding the registered `attr.properties` bag.

Our owned and custom generators (`compositionLoaders`, `lineageMappers`, `mustacheTemplates`,
`sseFrames`, `structuredCompletion`, `wizardData`) implement the same `Generator` interface as
the built-ins. Every custom generator and provider extension — what it makes, why stock
MetaObjects 1.4.0 does not cover it, its line count, and what would let us delete it — is
documented in
[`docs/how-metaobjects-is-used.md`](docs/how-metaobjects-is-used.md#custom-generators-and-metamodel-extensions).

## Add a wizard — one data file, one picture

Everything about a wizard is in one data file:

1. Write `data/wizards/<id>.yaml`. Copy an existing one: it holds the name, how the wizard
   speaks and thinks, their rivals, the line shown while the visitor waits and what their
   picture should show (`portrait`).
2. Add the picture `public/portraits/<id>.webp`. With a local ComfyUI running,
   `npm run gen:assets -- --wizard <id>` draws it from `portrait`.

Then run `npm run gen:db`. The gallery, the council and the prompts all pick the new wizard up;
no prompt, no metadata and no TypeScript changes. A rival that is no wizard stops the build with
both names. (10 personas ship; 5 run by default, and `CouncilRequest.wizardIds` in
`metaobjects/meta-council-request.yaml` bounds how many a visitor can seat.)

## Run it yourself

```bash
npm install
echo 'ANTHROPIC_API_KEY = "sk-ant-..."' > .dev.vars   # local only; gitignored
npm run check        # drift gate → verify → typecheck → tests (fails on drift; regen is npm run gen:db)
npm run dev          # wrangler dev
```

**Fork & deploy:** create your own Cloudflare KV + D1 and swap their ids in
[`wrangler.jsonc`](wrangler.jsonc) (they're non-secret account resources); set a `SEARCH_URL`
Worker secret if you want the optional SearXNG-backed search (it degrades gracefully without one),
plus `SEARCH_API_TOKEN` (`wrangler secret put SEARCH_API_TOKEN`) if your endpoint expects a Bearer token,
and optionally `TIMERS_KEY` (`wrangler secret put TIMERS_KEY`) to enable the guarded `/timers` and
`/timers/page` call-timings routes ([runbook § Call timings](docs/runbook.md#call-timings)).
The committed Turnstile site key belongs to wizardsofodd.com, so swap in your own widget's keys
([runbook § Turnstile setup](docs/runbook.md#turnstile-setup-one-time-per-environment)).
Portraits/background are AI-generated (local SDXL) and covered by the repo license.

## Repo map

```
metaobjects/      the metadata spine (entities, value-objects, prompts, toolcalls, sse-frames, requirements)
rows/             fixed rows for entities (usage and spend limits in rows/Limit.yaml, checked by meta verify --dialect d1)
insights/         where the site runs, what it offers and what it calls; no build, test or deploy reads it
data/             instance data OUTSIDE the metadata: wizard YAML + Mustache prompt text
codegen/          owned composition-loaders generator (entity, barrel and names run as shipped)
src/codegen/      custom generators + the project provider
src/**/generated/ generated code (drift-gated; never hand-edited)
src/             the Worker: council orchestrator, D1 layer, LLM calls, React SPA, SSR share pages
docs/             architecture.md, adr/, how-metaobjects-is-used.md, runbook.md, generated/agent/ (drift-gated agent pages)
.claude/, .metaobjects/  the shipped agent-context (skills + AGENTS.md) for coding agents
```

More: [`docs/architecture.md`](docs/architecture.md) · [`docs/how-metaobjects-is-used.md`](docs/how-metaobjects-is-used.md) · [`docs/adr/`](docs/adr/) · [`docs/runbook.md`](docs/runbook.md).

## Scope & status

Live and deployed on Cloudflare Workers. This is a **reference project**: the app's feature
set is intentionally frozen; bug reports and doc PRs are welcome, and questions about MetaObjects
itself go to [metaobjects.dev](https://metaobjects.dev). Licensed under Apache-2.0.

Using MetaObjects? [Tell us what you're building](https://github.com/metaobjectsdev/wizardsofodd/issues/new), and star the project if it helps you.
