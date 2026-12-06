-- D-43 (2026-12-06): a run digest is made when a dashboard prompt run finishes all its linked jobs. Additive only.
-- It is stored with the daily digests (trigger 'run') and points at its prompt run, at most one per run.
ALTER TABLE nightly_digests DROP CONSTRAINT IF EXISTS nightly_digests_trigger_check;
ALTER TABLE nightly_digests ADD CONSTRAINT nightly_digests_trigger_check CHECK (trigger IN ('schedule', 'cli', 'dashboard', 'run'));
ALTER TABLE nightly_digests ADD COLUMN IF NOT EXISTS prompt_run_id uuid;
CREATE UNIQUE INDEX IF NOT EXISTS nightly_digests_prompt_run ON nightly_digests(prompt_run_id) WHERE prompt_run_id IS NOT NULL;
