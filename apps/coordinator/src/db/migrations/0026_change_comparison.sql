-- A test run can compare a changed version of an app with the version before it. `side` and `round` say which version
-- a job is for and which try it is; `pair` is the plan position of the first job on the changed version.
ALTER TABLE test_run_items ADD COLUMN IF NOT EXISTS side text CHECK (side IN ('head','base'));
ALTER TABLE test_run_items ADD COLUMN IF NOT EXISTS round int NOT NULL DEFAULT 1;
ALTER TABLE test_run_items ADD COLUMN IF NOT EXISTS pair int;
ALTER TABLE test_runs ADD COLUMN IF NOT EXISTS comparison jsonb;
