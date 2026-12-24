DROP INDEX "idx_councils_created_at";

ALTER TABLE "councils" DROP COLUMN "cost_micro_usd";

ALTER TABLE "councils" DROP COLUMN "ip_hash";

DROP TABLE "spend_ledger";
