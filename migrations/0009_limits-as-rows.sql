CREATE TABLE "usage_limit" (
  "code" VARCHAR(40) PRIMARY KEY NOT NULL,
  "counts" TEXT NOT NULL,
  "applies_to" TEXT NOT NULL,
  "per" TEXT NOT NULL,
  "max" INTEGER NOT NULL,
  "warn_at" INTEGER,
  "message" VARCHAR(200) NOT NULL,
  CONSTRAINT "usage_limit_counts_chk" CHECK ("counts" IN ('councils', 'spentMicroUsd', 'turnstileFailures')),
  CONSTRAINT "usage_limit_applies_to_chk" CHECK ("applies_to" IN ('site', 'address', 'visitor')),
  CONSTRAINT "usage_limit_per_chk" CHECK ("per" IN ('hour', 'day', 'month')),
  CONSTRAINT "usage_limit_max_numeric_chk" CHECK ("max" >= 0),
  CONSTRAINT "usage_limit_warn_at_numeric_chk" CHECK ("warn_at" >= 0)
);

INSERT INTO "usage_limit" ("code", "counts", "applies_to", "per", "max", "message")
VALUES ('questionsPerVisitor', 'councils', 'visitor', 'day', 5, 'You have asked the Guild enough for one day. Return tomorrow.'),
       ('questionsPerAddress', 'councils', 'address', 'day', 5, 'This dwelling has consulted the Guild enough today.'),
       ('questionsPerDay', 'councils', 'site', 'day', 30, 'The Guild is overwhelmed today; return tomorrow.'),
       ('moneyPerVisitor', 'spentMicroUsd', 'visitor', 'day', 600000, 'You have asked the Guild enough for one day. Return tomorrow.'),
       ('moneyPerAddress', 'spentMicroUsd', 'address', 'day', 600000, 'This dwelling has consulted the Guild enough today.'),
       ('moneyPerHour', 'spentMicroUsd', 'site', 'hour', 750000, 'The Guild has closed its doors for today; return tomorrow.'),
       ('turnstileFailuresPerAddress', 'turnstileFailures', 'address', 'day', 3, 'The Guild no longer answers this dwelling.')
ON CONFLICT ("code") DO UPDATE
  SET "counts" = excluded."counts",
      "applies_to" = excluded."applies_to",
      "per" = excluded."per",
      "max" = excluded."max",
      "message" = excluded."message";
INSERT INTO "usage_limit" ("code", "counts", "applies_to", "per", "max", "warn_at", "message")
VALUES ('moneyPerDay', 'spentMicroUsd', 'site', 'day', 2000000, 500000, 'The Guild has spent all its candles for now; return tomorrow.'),
       ('moneyPerMonth', 'spentMicroUsd', 'site', 'month', 20000000, 10000000, 'The Guild has spent all its candles for now; return tomorrow.')
ON CONFLICT ("code") DO UPDATE
  SET "counts" = excluded."counts",
      "applies_to" = excluded."applies_to",
      "per" = excluded."per",
      "max" = excluded."max",
      "warn_at" = excluded."warn_at",
      "message" = excluded."message";
