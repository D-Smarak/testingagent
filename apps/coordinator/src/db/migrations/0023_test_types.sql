-- The standard test type a job was started as (packages/contracts/src/test-types.ts). Additive only; NULL for other jobs.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS test_type text;
CREATE INDEX IF NOT EXISTS jobs_test_type ON jobs(test_type, created_at DESC) WHERE test_type IS NOT NULL;
