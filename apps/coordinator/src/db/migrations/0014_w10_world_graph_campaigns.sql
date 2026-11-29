-- W10 X2.1 world graph kept across runs, and X2.4 campaign engine. Forward-only and additive.
-- Numbering: written as 0012 on the track branch (loadMigrations refuses gaps); the plan reserves 0014 and the main
-- session renumbers at merge. The map is keyed per project, platform and build family (plan Appendix F).

-- The build each family is currently on. A merge from a different build advances it and stales the family's cells.
CREATE TABLE IF NOT EXISTS world_builds (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  platform text NOT NULL CHECK (platform IN ('android', 'ios', 'web', 'headless', 'gym')),
  build_family text NOT NULL CHECK (build_family ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$'),
  build_id text NOT NULL,
  previous_build_id text,
  changed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, platform, build_family)
);

CREATE TABLE IF NOT EXISTS world_cells (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  platform text NOT NULL,
  build_family text NOT NULL,
  state_id text NOT NULL CHECK (length(state_id) BETWEEN 1 AND 220),
  route text,
  structure_key text,
  first_seen_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  visits int NOT NULL DEFAULT 1 CHECK (visits >= 0),
  untried_actions int NOT NULL DEFAULT 0 CHECK (untried_actions >= 0),
  -- true from a new build until a run on that build revisits the cell
  stale boolean NOT NULL DEFAULT false,
  last_build_id text,
  last_job_id uuid REFERENCES jobs(id) ON DELETE SET NULL,
  PRIMARY KEY (project_id, platform, build_family, state_id),
  FOREIGN KEY (project_id, platform, build_family) REFERENCES world_builds(project_id, platform, build_family) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS world_cells_frontier ON world_cells(project_id, platform, build_family, untried_actions DESC) WHERE untried_actions > 0 OR stale;
CREATE INDEX IF NOT EXISTS world_cells_route ON world_cells(project_id, platform, build_family, route);

CREATE TABLE IF NOT EXISTS world_edges (
  project_id uuid NOT NULL,
  platform text NOT NULL,
  build_family text NOT NULL,
  from_state text NOT NULL,
  to_state text NOT NULL,
  action_key text NOT NULL CHECK (length(action_key) BETWEEN 1 AND 240),
  count int NOT NULL DEFAULT 1 CHECK (count >= 0),
  changed boolean NOT NULL DEFAULT false,
  last_build_id text,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, platform, build_family, from_state, action_key, to_state),
  FOREIGN KEY (project_id, platform, build_family) REFERENCES world_builds(project_id, platform, build_family) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS world_recipes (
  project_id uuid NOT NULL,
  platform text NOT NULL,
  build_family text NOT NULL,
  state_id text NOT NULL,
  route text,
  -- seam-compatible ExploreStepAction list (labels clipped, secret text never stored) and the role/position steps
  steps jsonb NOT NULL DEFAULT '[]',
  addressed jsonb,
  steps_hash text NOT NULL,
  length int NOT NULL CHECK (length >= 0),
  attempts int NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  successes int NOT NULL DEFAULT 0 CHECK (successes >= 0 AND successes <= attempts),
  verified_at timestamptz,
  verified_build_id text,
  stale boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, platform, build_family, state_id),
  FOREIGN KEY (project_id, platform, build_family) REFERENCES world_builds(project_id, platform, build_family) ON DELETE CASCADE
);

-- Campaigns (X2.4): a budgeted series of slots (at most 30 minutes, one device each) across devices.
CREATE TABLE IF NOT EXISTS campaign_policies (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  environment_id uuid NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9-]{0,59}$'),
  enabled boolean NOT NULL DEFAULT true,
  triggers text[] NOT NULL DEFAULT ARRAY['manual']::text[] CHECK (triggers <@ ARRAY['build-ready', 'nightly', 'manual']::text[]),
  nightly_hour_utc int CHECK (nightly_hour_utc BETWEEN 0 AND 23),
  spec jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, name)
);

CREATE TABLE IF NOT EXISTS campaigns (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  environment_id uuid NOT NULL REFERENCES environments(id),
  policy_id uuid REFERENCES campaign_policies(id) ON DELETE SET NULL,
  trigger text NOT NULL CHECK (trigger IN ('build-ready', 'nightly', 'manual')),
  -- idempotency: one campaign per build per policy, per night per policy, per manual request
  trigger_key text NOT NULL CHECK (length(trigger_key) BETWEEN 1 AND 200),
  platform text NOT NULL,
  build_family text NOT NULL,
  build_job_id uuid REFERENCES jobs(id) ON DELETE SET NULL,
  build_sha256 text CHECK (build_sha256 IS NULL OR build_sha256 ~ '^[a-f0-9]{64}$'),
  arm text NOT NULL DEFAULT 'w10' CHECK (arm ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  budget_device_minutes int NOT NULL CHECK (budget_device_minutes BETWEEN 1 AND 1440),
  slot_minutes int NOT NULL CHECK (slot_minutes BETWEEN 1 AND 30),
  spec jsonb NOT NULL,
  plan jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'running', 'finished', 'blocked', 'cancelled')),
  reward double precision,
  reason text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (project_id, trigger_key)
);
CREATE INDEX IF NOT EXISTS campaigns_project ON campaigns(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS campaign_slots (
  id uuid PRIMARY KEY,
  campaign_id uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  ordinal int NOT NULL CHECK (ordinal >= 0),
  device_id text NOT NULL,
  minutes int NOT NULL CHECK (minutes BETWEEN 1 AND 30),
  arm text NOT NULL,
  -- the part of the map this slot starts from (frontier partition: cell ids and route groups)
  partition jsonb NOT NULL DEFAULT '{}',
  job_id uuid REFERENCES jobs(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'enqueued', 'finished', 'blocked', 'skipped', 'cancelled')),
  reward double precision,
  reason text,
  started_at timestamptz,
  finished_at timestamptz,
  UNIQUE (campaign_id, ordinal)
);
CREATE INDEX IF NOT EXISTS campaign_slots_job ON campaign_slots(job_id) WHERE job_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS campaign_slots_open ON campaign_slots(campaign_id, device_id, status);

-- Each slot's end runs: clean-room gate -> cluster -> rank -> board -> diagnosis.
CREATE TABLE IF NOT EXISTS campaign_stages (
  id uuid PRIMARY KEY,
  campaign_id uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  slot_id uuid NOT NULL REFERENCES campaign_slots(id) ON DELETE CASCADE,
  stage text NOT NULL CHECK (stage IN ('gate', 'cluster', 'rank', 'board', 'diagnosis')),
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'queued', 'running', 'done', 'skipped', 'blocked')),
  job_id uuid REFERENCES jobs(id) ON DELETE SET NULL,
  output jsonb,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (slot_id, stage)
);
CREATE INDEX IF NOT EXISTS campaign_stages_job ON campaign_stages(job_id) WHERE job_id IS NOT NULL;
