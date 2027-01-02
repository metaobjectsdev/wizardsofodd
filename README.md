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
| `object.entity` (Council, CouncilTurn, SpendLedger, Limit) — `source.rdb`, identity, `field.enum`, `field.object`, `relationship.composition`, fixed rows (`rows/Limit.yaml`) | `entityFile` (shipped) / `compositionLoaders` (owned) / `meta migrate` | Drizzle D1 tables + Zod + `findCouncilWithTurns` (`src/db/generated/`) + D1 migrations and fixed-row sync | `src/db/queries.ts`, `src/spend/`, share routes |
| field-level `extends: <Source>.<field>` lineage | `lineageMappers` (custom) | typed copies between `WizardOutput` and its descendants, and the public `SharedCouncil` view of a council row (`src/db/generated/*.lineage.ts`) | persistence, share page + JSON, prompt payloads |
| `object.value` payloads + `template.prompt` | `promptRender` | typed render handles (`src/render/generated/prompts.ts`) | `src/council/prompts.ts` |
| Mustache text (`data/templates/`) | `mustacheTemplates` (custom) | inlined template map + its `templateProvider` (`.../templates.ts`) | every render call |
| `template.toolcall` (with `@model`, `@effort`, `@maxTokens`) | `structuredCompletion` (custom) | Anthropic `tool_use` wrappers carrying the model id and token budget + retry/fallback ladder (`src/llm/generated/toolcalls.ts`) | orchestrator |
| `template.streamFrame` (a **project-local subtype**) | `sseFrames` (custom) | `CouncilFrame` discriminated union + `encodeCouncilFrame` / `toCouncilFrame` (`src/web/generated/council-frames.ts`) | orchestrator, Worker **and** React reducer |
| Wizard instance data (`data/wizards/`) | `wizardData` (custom) | typed roster, with the text written for the model in a file of its own that the browser never loads (`src/personas/generated/`) | orchestrator + gallery |

The wiring is one file: [`metaobjects.config.ts`](metaobjects.config.ts). Every generator
writes to a named **target** so `meta verify --codegen` diffs the *entire* generated
surface — nothing escapes the gate.

## The money shot — rename a field, watch the prompts fail

The whole point of a metadata spine is that the model and everything built from it
**cannot silently drift apart**, and the part no compiler covers is the prompt text.
The prompts are Mustache files that bind `{{question}}`. Rename that field and
TypeScript has no idea: `tsc` never reads a `.mustache` file, so it stays green while every
prompt would render an empty question. The template gate is what catches it.

The demo runs on the tag `drift-demo`, a kept version in which each of the ten wizards still
had a prompt file of their own. Prove it offline, once the packages are installed:

```bash
git clone --branch drift-demo https://github.com/metaobjectsdev/wizardsofodd.git
cd wizardsofodd
npm ci
```

Rename `question` in `metaobjects/meta-wizard-user-payload.yaml` to anything else, then run
`npm run demo:drift`:

```
meta: [brikUser] (prompt) ERR_VAR_NOT_ON_PAYLOAD: question
meta: [dominoUser] (prompt) ERR_VAR_NOT_ON_PAYLOAD: question
…  (all 10 wizard prompts)
meta: meta verify — 10 drift error(s) across 22 template(s).
meta: meta verify — codegen drift (2 file(s) differ from a fresh regen):
meta:   ~ src/db/generated/WizardUserPayload.ts (committed content differs from a fresh regen)
meta:   ~ src/render/generated/prompts.ts (committed content differs from a fresh regen)
```

**The ten `ERR_VAR_NOT_ON_PAYLOAD` lines are the point.** Each is a Mustache prompt that
still binds `{{question}}` after the payload stopped having one, and `npx tsc -b` passes
on the same tree. Run `npm run gen:db` and `tsc` does start failing, but only on the
TypeScript call sites that build the payload; fix those and `tsc` is green again while
`demo:drift` still reports all ten templates. The codegen lines below them are the
stale-generated-code gate, which disappears once you regenerate. The CI workflow
([`.github/workflows/meta-verify.yml`](.github/workflows/meta-verify.yml)) runs this same
gate on every PR.

On `main` the same rename gives one prompt error and the same two changed files, because all
wizards now share one user prompt.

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
- an Anthropic `@retryReminder` attr **added to** the core `template.toolcall` subtype, with the
  structured fallback payload riding the registered `attr.properties` bag.

Small custom generators (`sseFrames`, `structuredCompletion`, `wizardData`,
`mustacheTemplates`, `lineageMappers`) implement the same `Generator` interface as the built-ins.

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
plus `SEARCH_API_TOKEN` (`wrangler secret put SEARCH_API_TOKEN`) if your endpoint expects a Bearer token.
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
docs/             architecture.md, adr/, how-metaobjects-is-used.md
.claude/, .metaobjects/  the shipped agent-context (skills + AGENTS.md) for coding agents
```

More: [`docs/architecture.md`](docs/architecture.md) · [`docs/how-metaobjects-is-used.md`](docs/how-metaobjects-is-used.md) · [`docs/adr/`](docs/adr/) · [`docs/runbook.md`](docs/runbook.md).

## Scope & status

Live and deployed on Cloudflare Workers. This is a **reference project**: the app's feature
set is intentionally frozen; bug reports and doc PRs are welcome, and questions about MetaObjects
itself go to [metaobjects.dev](https://metaobjects.dev). Licensed under Apache-2.0.

Using MetaObjects? [Tell us what you're building](https://github.com/metaobjectsdev/wizardsofodd/issues/new), and star the project if it helps you.
