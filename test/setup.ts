import { applyD1Migrations, env } from "cloudflare:test";
import type { D1Migration } from "@cloudflare/vitest-pool-workers";
import { beforeAll } from "vitest";

// Single source of truth for the test D1 schema: replay the REAL migration
// files through @cloudflare/vitest-pool-workers' own readD1Migrations /
// applyD1Migrations (which uses wrangler's SQL splitter), so embedded semicolons
// inside string literals (such as refusal messages in usage_limit) are parsed
// the same way wrangler applies them. See docs/runbook.md.
const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };

beforeAll(async () => {
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
});
