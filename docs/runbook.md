# Runbook

Operational procedures for wizardsofodd.com. For *what* and *why*, see
[`architecture.md`](./architecture.md) and [`adr/`](./adr/).

## Deploy

```bash
cd <repo-root>
npm run deploy                                # predeploy gates, then wrangler deploy
```

`npm run deploy` is the only supported way to ship. Its `predeploy` step runs
`npm run check` (the drift gate `npm run demo:drift`, the portrait check, local D1
schema drift, `tsc`, the test suite), then `npm run verify:db:remote` (production D1
schema drift) and `npm run build:web`, and stops at the first failure. Never call
`wrangler deploy` directly: it skips every one of those gates.

**Deploy credentials.** `npm run deploy`, `npm run db:migrate:remote` and
`npm run verify:db:remote` run through [`scripts/cf-deploy.sh`](../scripts/cf-deploy.sh),
which uses the site's narrow deploy-only token, not `wrangler login` OAuth or an
account-wide key. It pulls `CLOUDFLARE_WORKERS_TOKEN_WIZARDSOFODD` and
`CLOUDFLARE_ACCOUNT_ID` from Infisical (`deploy` project, `dev` env) via `keys-axi run`,
exposes the token to wrangler as `CLOUDFLARE_API_TOKEN`, drops any inherited
`CLOUDFLARE_EMAIL` / `CLOUDFLARE_API_KEY` / `CLOUDFLARE_API_TOKEN`, and runs the
repo's own pinned wrangler from `node_modules/.bin`. The token covers Workers
Scripts, D1 and Workers KV writes plus Account Settings read on the account, and
Workers Routes write plus Zone read on `wizardsofodd.com` only, so a command outside
that scope (such as `wrangler tail`) still needs your own login.

Production deploys are direct from `main`. Smoke-check:

```bash
curl -s https://wizardsofodd.com/api/health   # 200 {"ok":true,"checks":{...}}; 503 names the failing check
curl -s https://wizardsofodd.com/version.json  # {"commit":"<full sha>","builtAt":"<UTC time>"} — the commit the live build was made from
```

## Stop or resume spending

```bash
scripts/kill-switch.sh on           # refuse new questions; no deploy, live within about a minute
scripts/kill-switch.sh off          # reopen
scripts/kill-switch.sh status       # closed by the operator, or by the automatic burst trip?
scripts/kill-switch.sh reset-trip   # clear the burst trip before UTC midnight
curl -s https://wizardsofodd.com/api/health/spend   # 200 {"state":"ok"}; 503 warn|capped|fault|killed|tripped
```

A council already running finishes its current call, then stops. After `reset-trip`, the
site trips again on the next council if the last 60 minutes are still over the burst cap.
The usage and spend limits live once in [`rows/Limit.yaml`](../rows/Limit.yaml) (loaded into
D1's `usage_limit` table), and the maximum wizards per question lives on
`CouncilRequest.wizardIds` in
[`metaobjects/meta-council-request.yaml`](../metaobjects/meta-council-request.yaml). Only
`KILL_SWITCH` stays in `wrangler.jsonc`, so the emergency stop still works if D1 cannot be
read. [ADR-0008](./adr/0008-cost-defenses.md) explains how the layers fit together.

Point an uptime monitor at `/api/health/spend` and alert on any status other than 200.

An address or visitor at its daily spend cap is refused until UTC midnight. Only repeated
Turnstile failures block an address for seven days.

To see what councils cost, or to lift a seven-day block on an address:

```bash
scripts/cf-deploy.sh wrangler d1 execute wizardsofodd --remote \
  --command "SELECT day, councils, spent_micro_usd / 1e6 AS usd FROM spend_ledger WHERE scope = 'all' ORDER BY day DESC LIMIT 31"
scripts/cf-deploy.sh wrangler kv key list --prefix blk:i: --binding RATE_LIMIT --remote
scripts/cf-deploy.sh wrangler kv key delete blk:i:<hash> --binding RATE_LIMIT --remote
```

## Live council smoke test

Do **not** `curl` `POST https://wizardsofodd.com/api/council` without a real
Cloudflare Turnstile token. Production validates `cfTurnstileToken` and fails
closed: a tokenless request is always refused with `429` (`"The Guild requires
proof you are not a ghost."`), never streams a council, and increments your
address's `turnstile_failures` counter in `spend_ledger`. Reaching the
`turnstileFailuresPerAddress` limit in [`rows/Limit.yaml`](../rows/Limit.yaml) in a
UTC day writes `blk:i:<hash>` to `RATE_LIMIT` KV
and blocks your address for seven days (see **Stop or resume spending** above to
list or clear a block, and [ADR-0008](./adr/0008-cost-defenses.md)).

Safe live checks (never increment Turnstile failures or spend tokens):

```bash
curl -sf https://wizardsofodd.com/api/health        # 200 {"ok":true,"checks":{...}} — Turnstile keys, bundle, D1, KV
curl -sf https://wizardsofodd.com/api/health/spend  # 200 {"state":"ok"}; 503 on warn|capped|fault|killed|tripped
curl -sf https://wizardsofodd.com/version.json      # {"commit":"<full sha>","builtAt":"<UTC time>"}
```

To smoke-test an actual live council end-to-end (for example, after rotating
`ANTHROPIC_API_KEY` or search credentials), open https://wizardsofodd.com in a
browser, let the Turnstile widget solve, and ask a question (e.g. `"What was
the South Sea Bubble?"`). Look for:
- All selected wizards reply (5 by default); Lorekeeper cites real URLs when
  search is configured and reachable, or notes his library is unreachable.
- A Verdict of the Guild card renders with stance, confidence, and evidence
  quality.
- The share link (`/c/<slug>`) loads the saved council.

To inspect the raw SSE stream from `curl`, test against local `npm run dev`
instead of production: put `TURNSTILE_SECRET = "TEST_BYPASS_TURNSTILE"` in
`.dev.vars` and include a non-empty `cfTurnstileToken` (a missing token is
still rejected even in bypass mode):

```bash
curl -sN -X POST http://127.0.0.1:8787/api/council \
  -H 'content-type: application/json' \
  -d '{"question":"What was the South Sea Bubble?","cfTurnstileToken":"dev"}' \
  | grep -E '^(event|data):' | head -30
```

Look for: `event: council`, 5 `event: wizard` frames, 1 `event: verdict`, and
`event: done`.

## Local dev

```bash
echo 'ANTHROPIC_API_KEY = "<dev key from <your-secrets-file>>"' > .dev.vars
npm run dev                                   # wrangler dev, default port 8787
```

Open the printed URL. `.dev.vars` is gitignored and only used by `wrangler dev`.

## Regenerate visual assets

1. **Start ComfyUI** (if not already running):
   ```bash
   cd <your ComfyUI checkout>
   nohup ./venv/bin/python main.py --listen 127.0.0.1 --port 8188 --lowvram \
     > /tmp/comfy.log 2>&1 &
   disown
   ```
   Use `--lowvram` to avoid the `BrokenPipeError` cold-start issue.

2. **Wait until ready:**
   ```bash
   until curl -s http://127.0.0.1:8188/system_stats >/dev/null; do sleep 1; done; echo ready
   ```

3. **Iterate on a prompt** and regenerate. A wizard's is `portrait` in
   `data/wizards/<id>.yaml` (run `npm run gen:db` after editing it); the background's and
   the seal's are `scripts/prompts/<slug>.txt`.
   ```bash
   npm run gen:assets -- --wizard grumbel            # one wizard
   npm run gen:assets -- --background                # the background
   npm run gen:assets                                # all 12 (background, seal, and 10 wizards)
   ```
   Outputs land at `public/background.webp` and `public/portraits/<slug>.webp`.

4. **Stop ComfyUI when done:**
   ```bash
   pkill -f "main.py --listen"
   ```

5. **If the verdict-seal regenerates**, also redo the favicons:
   ```bash
   npm run gen:favicons                              # writes 16/32/180/192/512.png
   ```

6. **Commit + deploy** — same as the deploy procedure above.

See [ADR-0003](./adr/0003-comfyui-for-dev-image-gen.md) for why local ComfyUI
instead of RunPod/CF AI for one-off content.

## Adding a wizard

Everything about a wizard is in one data file:

1. Write `data/wizards/<id>.yaml`. Copy an existing one: it holds the name, how the wizard
   speaks and thinks, their rivals, the line shown while the visitor waits and what their
   picture should show (`portrait`).
2. Add the picture `public/portraits/<id>.webp` (see "Regenerate visual assets").

Then run `npm run gen:db`. It stops, naming both, if the wizard's `id` differs from the file name
or the wizard bickers with an id no wizard has.
`npm run check` then runs the drift gate, checks the picture and runs the tests.

- Leave `defaultEnabled: false` unless the wizard should answer visitors who choose nobody.
- Without `order` the wizard speaks last; without `closing` they use the shared wording for
  handing in an answer.

To remove a wizard, delete the data file and the picture, take their id out of the other
wizards' `bickersWith`, then run `npm run gen:db && npm run check`.

## Rotate keys

All Worker secrets are set via `wrangler secret put <NAME>` (interactive paste —
never on the command line). The host-side copies live in
`<your-secrets-file>` (chmod 600).

| Secret | Source | What it does |
|---|---|---|
| `ANTHROPIC_API_KEY` | Anthropic console → Settings → API Keys | LLM calls for council |
| `TURNSTILE_SECRET` | Cloudflare dashboard → Turnstile → widget secret | Verifies visitor Turnstile tokens |
| `SEARCH_URL` | Your search endpoint | Optional SearXNG search base URL |
| `CF_ACCESS_CLIENT_ID` | CF Zero Trust → Access → Service Auth → Service Tokens → `wizardsofodd-worker` | Search-endpoint auth |
| `CF_ACCESS_CLIENT_SECRET` | Same | (paired with above; shown ONCE on creation) |
| `SEARCH_API_TOKEN` | Your search endpoint | Optional Bearer token for the search endpoint |
| `TIMERS_KEY` | Generated by the operator (e.g. `openssl rand -hex 32`) | Optional secret enabling and guarding `GET /timers` and `GET /timers/page` |

Rotation procedure:

```bash
# 1. Create a fresh value in the issuing console (Anthropic / CF dashboard).
# 2. Push to Worker:
cd <repo-root>
npx wrangler secret put ANTHROPIC_API_KEY     # paste new value
# 3. Update the host-side mirror:
$EDITOR <your-secrets-file>
chmod 600 <your-secrets-file>
# 4. Revoke the old value in the issuing console.
# 5. Smoke-test the live council (above) to confirm nothing broke.
```

For the CF Access service token specifically, the dashboard path is:
**Zero Trust → Access → Service Auth → Service Tokens** → find
`wizardsofodd-worker` → *Refresh* (creates a new secret; the policy on the
"Home Portal" Access app keeps pointing at the same token id, no policy change
needed).

## Inspect / manage the CF Access plumbing

The Worker reaches the protected SearXNG via the `wizardsofodd-worker` service
token, which is attached to the "Home Portal" Access app (`id <access-app-id>`,
covers `<your-host>` + `searxng.example.com` via `self_hosted_domains`).

```bash
# Verify the policy is still in place (needs a CF API token with Access:Apps:Edit)
CF=<your-api-token>
ACCT=<account-id>
APP=<access-app-id>
curl -s "https://api.cloudflare.com/client/v4/accounts/$ACCT/access/apps/$APP" \
  -H "Authorization: Bearer $CF" \
  | python3 -c "import sys,json;a=json.load(sys.stdin)['result'];print([p['name'] for p in (a.get('policies') or [])])"
# Expect: ["Allow wizardsofodd-worker service token"]
```

## Call timings

When the `TIMERS_KEY` Worker secret is set, two shipped MetaObjects routes are
mounted (unset or empty, neither route exists and both answer 404):

- **Page:** open `https://wizardsofodd.com/timers/page` in a browser and paste
  `TIMERS_KEY`. The page keeps the key in memory only and reads `GET /timers`.
- **CLI / text or JSON:** `curl -H "Authorization: Bearer $TIMERS_KEY" https://wizardsofodd.com/timers`
  (add `-H "Accept: application/json"` for JSON). Reading never resets counters.

Each row is a fixed `(name, kind)` pair for an outside call — streamed wizard
answers appear as two rows (`firstWord` and `complete`) alongside the Clerk's
verdict, web search, Turnstile check, D1 queries and KV controls.

**Cloudflare Workers limits to keep in mind:**
- **Per-copy, in-memory only:** each running Worker copy (isolate) keeps its own
  counts and loses them when that copy stops or scales down, so refreshing can
  hit a different copy (`copy:` id).
- **Pure computing shows as about `0 ms`:** Cloudflare Workers does not advance
  the clock during CPU-only work, so only calls that wait on I/O (Anthropic,
  search, Turnstile, D1, KV) accumulate wall time.

## Logs

```bash
npx wrangler tail wizardsofodd                # live tail
```

`console.error` calls from the stream's catastrophic-error branch (`[council] stream error`)
show up here.

## Migrate

New D1 migrations in `migrations/` are generated from the metadata by `meta migrate --dialect d1`.
After changing an entity under `metaobjects/`, run `npm run gen:db`, then write the
migration and apply it locally:

```bash
npx meta migrate --dialect d1 --d1 DB --out-dir migrations --slug <what-changed>
npm run verify:db                             # applies it to local D1, then checks schema drift
npm run db:migrate:remote                     # apply to production D1 (before npm run deploy)
```

`meta migrate` also writes a down file under `migrations/.down/`; move it to
`migrations/rollbacks/<name>.down.sql` (wrangler applies every `.sql` in
`migrations/`, so a down file must not sit there). Read the generated SQL before
committing it: a change SQLite cannot `ALTER` (a new CHECK, a narrower column) is a
table rebuild, and a CHECK fails on any existing row that violates it, so query
production for violating rows first.

Shipped so far: `0001_init.sql` to `0005_drop_dead_followups.sql` (hand-written,
from before the project adopted `meta migrate`), `0006_reconcile-schema.sql` (rebuild
that brought the live schema in line with the metadata's CHECKs),
`0007_link-verdict-and-council-id.sql` (rebuild for the verdict confidence CHECK,
`council_turns.council_id` at the slug width, and the 600-char question cap),
`0008_spend-guard.sql` (the `spend_ledger` table, plus `ip_hash`, `cost_micro_usd`
and a `created_at` index on `councils`; it only adds, so it needs no precheck), and
`0009_limits-as-rows.sql` (the `usage_limit` table and its nine fixed rows from
`rows/Limit.yaml`; rollback in `migrations/rollbacks/0009_limits-as-rows.down.sql`).

**Rollout order and rollback for `usage_limit` (migration 0009).**
1. **Migrate production D1 first:** run `npm run db:migrate:remote` **before**
   `npm run deploy`. The new Worker reads all nine rows from `usage_limit` on every
   request and fails closed (429 closed-Guild message, 503 `fault` on
   `/api/health/spend`) if the table or any required row is absent.
2. **Deploy the Worker second:** run `npm run deploy`. Its `predeploy` step runs
   `npm run verify:db:remote` (`meta verify --dialect d1 --d1 DB --remote`), which
   checks that both the `usage_limit` schema and all nine rows match `rows/Limit.yaml`
   and refuses to ship the Worker if migration 0009 has not been applied yet.
3. **How to go back:** roll back the Worker deployment first (redeploy the previous
   commit or run `scripts/cf-deploy.sh wrangler rollback`). The previous Worker reads
   limits from its `wrangler.jsonc` vars and ignores `usage_limit`, so traffic recovers
   immediately with no database change. Only after no live Worker reads `usage_limit`,
   drop the table if needed using `migrations/rollbacks/0009_limits-as-rows.down.sql`
   (`DROP TABLE "usage_limit";`) — never drop `usage_limit` while the new Worker is
   live.

**Changing a limit.**
- **Usage or spend limits (counts, caps, warning thresholds, refusal messages):**
  1. Edit the row in [`rows/Limit.yaml`](../rows/Limit.yaml).
  2. Write the migration: `npx meta migrate --dialect d1 --d1 DB --out-dir migrations --slug <what-changed>`.
     Move the generated down file from `migrations/.down/` into
     `migrations/rollbacks/<name>.down.sql` and commit `migrations/.rows.d1.json` with
     the migration.
  3. Verify locally: `npm run verify:db && npm run check`.
  4. Apply to production D1: `npm run db:migrate:remote`.
  5. **No Worker deploy is needed** for a change to `max`, `warnAt`, or `message` in
     `rows/Limit.yaml`: the Worker reads `usage_limit` from D1 on every request, so
     the updated row takes effect as soon as `db:migrate:remote` finishes. Commit and
     merge the migration and `rows/Limit.yaml` to `main` so future deploys pass
     `verify:db:remote`.
- **Maximum wizards per question:** edit `validator.array` on
  `CouncilRequest.wizardIds` in
  [`metaobjects/meta-council-request.yaml`](../metaobjects/meta-council-request.yaml),
  then run `npm run gen:db && npm run check && npm run deploy`. That limit is compiled
  into both the Worker and the SPA bundle, so it needs a deploy and no D1 migration.

**Precheck before migration 0007.** Run these against production D1 before
`npm run db:migrate:remote`:

```sql
SELECT count(*) FROM councils WHERE verdict_confidence < 0 OR verdict_confidence > 1;
SELECT count(*) FROM councils WHERE length(question) > 600;
SELECT count(*) FROM council_turns WHERE length(council_id) <> 8;
```

If the first returns a non-zero count, the rebuild's `INSERT` fails on the new
confidence CHECK: stop, then correct or clamp those rows before migrating. The other
two do not fail the migration (SQLite does not enforce `VARCHAR` widths) but mark rows
that break the declared model: review them before migrating.

**`db:migrate:remote` is NOT automatic** — for a change that adds a migration, run it
against production D1 *before* `npm run deploy`. The `predeploy` step runs
`npm run verify:db:remote`, which fails on the schema drift until the migration is
applied, so the deploy stops there instead of shipping a Worker that writes to a
schema production does not have yet.

> **Test schema:** the Workers-pool test D1 replays `migrations/*.sql` directly
> via `@cloudflare/vitest-pool-workers`' `readD1Migrations` (`vitest.config.workers.ts`)
> and `applyD1Migrations` (`test/setup.ts`), using wrangler's own SQL splitter. New
> migrations are picked up automatically — no manual schema sync.

## Common gotchas

- **`compatibility_date` is `2024-12-30`** intentionally (matches the Workers
  runtime version the test pool bundles). Don't bump it past whatever the
  installed `@cloudflare/vitest-pool-workers` supports or tests will warn-spam.
- **`wrangler.jsonc`'s `run_worker_first: ["/api/*", "/c/*", "/timers", "/timers/page", "/version.json"]`** is what lets
  those paths reach the Worker ahead of static assets. If `/api/health` or `/timers/page` starts returning the 404
  page or `/version.json` loses `Cache-Control: no-store`, that's the first thing to check.
- **ComfyUI cold start sometimes hits `BrokenPipeError`** on the first
  generation. Always start with `--lowvram`; if it errors anyway, restart it.

## Turnstile setup (one-time, per environment)

1. **Create the Turnstile site** in the Cloudflare dashboard:
   - Zero Trust → Turnstile → Add site
   - Domain: `wizardsofodd.com` (add `www.wizardsofodd.com` and `localhost` too)
   - Widget mode: **Managed** (lets CF pick invisible vs interactive per request)
   - Copy the **site key** (public) and **secret key** (private)

2. **Commit the public site key** as `vars.TURNSTILE_SITE_KEY` in `wrangler.jsonc`.
   It is the only source: `vite build` bakes it into the SPA bundle, and the Worker
   reads the same var for `GET /api/health`. `vite build` (so `npm run build:web` and
   `npm run deploy`) fails when it is missing or one of Cloudflare's test keys
   (`1x00000000000000000000AA` and the other `1x`/`2x`/`3x000…` keys). Run
   `npm run build:web` and commit the rebuilt `public/`; delete the old
   `public/assets/index-*.js` first, since the build keeps the output directory.

3. **Set the secret key as a Worker secret (NOT a var)**, through `cf-deploy.sh`:
   ```bash
   scripts/cf-deploy.sh bash -c 'wrangler secret put TURNSTILE_SECRET' < secret-file
   ```
   The production site key and secret are kept in Infisical, project
   `wizardsofodd-prod`, env `prod` (`TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET`).
   The tests use the `TEST_BYPASS_TURNSTILE` secret (`vitest.config.workers.ts`), and
   local `wrangler dev` can use it from `.dev.vars`; `GET /api/health` reports that
   value as not a real secret.

## Anthropic console budget cap (one-time)

The ultimate safety net — independent of any Worker code path. Spend limits apply to an
organization or a workspace, not to a single API key, so give the site's key a workspace
of its own.

1. In the Anthropic Console, create a workspace for the site and issue its API key there
2. Set that workspace's **monthly spend limit to $20**
3. When hit, Anthropic returns 429s; our existing error path renders
   "the tower went dark unexpectedly" gracefully.

## Pre-deploy checklist

Before every `npm run deploy`:

```bash
# 1. Gates green (predeploy runs this again, but run it before the checks below)
npm run check

# 2. Turnstile secret is set as a Worker SECRET
npx wrangler secret list | grep -q '^TURNSTILE_SECRET' \
  || (echo 'FATAL: TURNSTILE_SECRET not set as secret'; exit 1)

# 3. Deploy (predeploy reruns the gates, then builds the SPA; the build fails on a
#    missing or test Turnstile site key)
npm run deploy

# 4. Health is 200: real site key in the Worker and in the served bundle, real
#    secret, D1 and KV reachable
curl -sf https://wizardsofodd.com/api/health
```

The guards are intentionally hard-fail. If you see "FATAL", fix
before deploying — bypassing them ships the site open to abuse.

## Live verification after deploy

```bash
# Healthcheck
curl -s https://wizardsofodd.com/api/health   # 200 {"ok":true,"checks":{...}}; 503 names the failing check

# The live build names its commit (served no-store, so it is never a stale cache)
curl -s https://wizardsofodd.com/version.json  # {"commit":"<full sha>","builtAt":"<UTC time>"}; compare with the deployed commit

# Missing-token → 429. Run it once: reaching turnstileFailuresPerAddress in a UTC day blocks your address for a week
curl -s -X POST https://wizardsofodd.com/api/council \
  -H 'content-type: application/json' \
  -d '{"question":"test"}' \
  | grep -i ghost   # should match "...not a ghost."
```

Then open https://wizardsofodd.com in a browser and confirm:
- Turnstile widget renders
- Solving it (or auto-solving) → form submits → the selected wizards (5 by default) + verdict

## Tech debt — friction driven upstream

Through the rc era this project relied on several codegen workarounds (vendored
tarballs, local Zod schemas, `as unknown as` casts) for bugs in the payload/queries
generators. They all shipped upstream and were removed; the project now tracks the
released line (the `@metaobjectsdev/*` pins in `package.json`). The short version of that friction
— and the bugs this project surfaced, including the drift-gate blind spot it had and the
`promptRender` FQN fix that landed in 0.15.18 — lives in the friction log in
[how-metaobjects-is-used.md](./how-metaobjects-is-used.md).
