-- Fleet task C3: lanes and data classes (docs/fleet/CONTRACTS.md §3, §4, §6). Additive and idempotent.
-- 1. Environment kind `qa` (the synthetic qa-clone lane). The CHECK is replaced by a wider one; every existing row
--    (local, staging, production) still satisfies it.
ALTER TABLE environments DROP CONSTRAINT IF EXISTS environments_kind_check;
ALTER TABLE environments ADD CONSTRAINT environments_kind_check CHECK (kind IN ('local','qa','staging','production'));

-- 2. The data class of every job, derived by the coordinator from the environment kind and the evidence the job is
--    built from (never from the job's own claim). 0 = synthetic, 1 = live.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS data_class smallint NOT NULL DEFAULT 0;
ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_data_class_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_data_class_check CHECK (data_class IN (0,1));
-- Backfill: jobs already recorded in a staging or production environment are Class 1.
UPDATE jobs SET data_class=1
  WHERE data_class=0 AND environment_id IN (SELECT id FROM environments WHERE kind IN ('staging','production'));
