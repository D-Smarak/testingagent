-- A test run: several test types on one project, one job at a time, in a fixed order (packages/contracts/src/test-plan.ts).
-- Additive only. The order and the progress live here, so a run goes on after a restart.
CREATE TABLE IF NOT EXISTS test_runs(
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects,
  mode text NOT NULL,
  request jsonb NOT NULL,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','stopped','finished')),
  result text CHECK (result IN ('passed','failed','incomplete')),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
-- Two runs on one project would disturb each other.
CREATE UNIQUE INDEX IF NOT EXISTS test_runs_one_active ON test_runs(project_id) WHERE status='running';
CREATE TABLE IF NOT EXISTS test_run_items(
  run_id uuid NOT NULL REFERENCES test_runs ON DELETE CASCADE,
  position int NOT NULL,
  test_type text NOT NULL,
  environment text,
  target_id text,
  input jsonb NOT NULL DEFAULT '{}',
  reason text NOT NULL,
  estimate_seconds int NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','passed','failed','blocked','interrupted','cancelled','skipped')),
  attempt int NOT NULL DEFAULT 1,
  job_id uuid REFERENCES jobs,
  findings int NOT NULL DEFAULT 0,
  note text,
  PRIMARY KEY(run_id, position)
);
CREATE INDEX IF NOT EXISTS test_run_items_job ON test_run_items(job_id) WHERE job_id IS NOT NULL;
