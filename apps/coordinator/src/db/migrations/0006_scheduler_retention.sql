-- Milestone A5: 24/7 scheduler state, circuit breakers (also persisting model cooldowns and provider quotas across
-- coordinator restarts), retention bookkeeping and budget caps. Additive only.
CREATE TABLE IF NOT EXISTS schedules (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  environment_id uuid REFERENCES environments(id) ON DELETE SET NULL,
  name text NOT NULL,
  cadence text NOT NULL CHECK (cadence IN ('smoke', 'regression', 'exploration', 'security')),
  interval_seconds int NOT NULL CHECK (interval_seconds >= 300),
  jitter_seconds int NOT NULL DEFAULT 0,
  spec jsonb NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  declared boolean NOT NULL DEFAULT true,
  next_run_at timestamptz NOT NULL DEFAULT now(),
  last_run_at timestamptz,
  consecutive_failures int NOT NULL DEFAULT 0,
  backoff_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, name)
);
CREATE TABLE IF NOT EXISTS schedule_runs (
  id uuid PRIMARY KEY,
  schedule_id uuid NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  slot_at timestamptz NOT NULL,
  job_ids uuid[] NOT NULL DEFAULT '{}',
  status text NOT NULL CHECK (status IN ('enqueued', 'skipped', 'passed', 'failed', 'blocked')),
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (schedule_id, slot_at)
);
CREATE INDEX IF NOT EXISTS schedule_runs_open ON schedule_runs(status) WHERE status = 'enqueued';
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS schedule_run_id uuid REFERENCES schedule_runs(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS jobs_lane_queue ON jobs(lane, status, created_at);
UPDATE jobs SET lane = CASE WHEN engine IN ('maestro','artemis','install','mobile-flow','mobile-explore','repair','command','flutter-build','flutter-test','api-fuzz','image-scan','repo-secrets','static-analysis','apk-audit','load','fault-injection') THEN 'heavy' ELSE 'light' END WHERE lane IS NULL;

CREATE TABLE IF NOT EXISTS circuit_breakers (
  key text PRIMARY KEY,
  state text NOT NULL CHECK (state IN ('closed', 'open', 'half_open')),
  failures int NOT NULL DEFAULT 0,
  opened_at timestamptz,
  next_probe_at timestamptz,
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS artifacts_retention ON artifacts(retention_class, pruned_at, created_at);
CREATE INDEX IF NOT EXISTS model_usage_job ON model_usage(job_id);

UPDATE settings SET value = value || '{"dailyUsd": 0, "monthlyUsd": 0, "perJobUsd": 0, "requireZdrForPaid": true}'::jsonb
  WHERE key = 'budget' AND NOT value ? 'requireZdrForPaid';
INSERT INTO settings(key, value) VALUES ('scheduler', '{"enabled": false}'::jsonb) ON CONFLICT DO NOTHING;
INSERT INTO settings(key, value) VALUES ('retention', '{"standardDays": 7, "incidentGraceDays": 30}'::jsonb) ON CONFLICT DO NOTHING;
