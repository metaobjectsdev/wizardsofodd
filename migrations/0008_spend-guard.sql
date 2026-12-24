CREATE TABLE "spend_ledger" (
  "day" VARCHAR(10) NOT NULL,
  "scope" VARCHAR(66) NOT NULL,
  "councils" INTEGER NOT NULL DEFAULT 0,
  "spent_micro_usd" INTEGER NOT NULL DEFAULT 0,
  "reserved_micro_usd" INTEGER NOT NULL DEFAULT 0,
  "turnstile_failures" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("day", "scope")
);

ALTER TABLE "councils" ADD COLUMN "ip_hash" VARCHAR(16);

ALTER TABLE "councils" ADD COLUMN "cost_micro_usd" INTEGER;

CREATE INDEX "idx_councils_created_at" ON "councils" ("created_at");
