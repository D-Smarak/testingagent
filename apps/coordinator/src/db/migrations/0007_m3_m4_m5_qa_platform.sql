-- Milestones M3, M4, M5: Owner Decision Cards, Test Quarantine & Promotion Pipeline,
-- BRD Traceability Rules, Kanban Workflow Stage, and Unified Full-Catalog Coverage Ledger
-- (Flutter routes + Live OpenAPI operations + Web routes). Additive only.

ALTER TABLE incidents
  ADD COLUMN IF NOT EXISTS kanban_stage text NOT NULL DEFAULT 'triage'
    CHECK (kanban_stage IN ('needs_decision', 'triage', 'in_fix', 'resolved'));

UPDATE incidents
SET kanban_stage = CASE
  WHEN status IN ('resolved', 'dismissed') THEN 'resolved'
  WHEN status IN ('diagnosing', 'verifying', 'verified') THEN 'in_fix'
  ELSE 'triage'
END
WHERE kanban_stage = 'triage' AND status IN ('resolved', 'dismissed', 'diagnosing', 'verifying', 'verified');

CREATE TABLE IF NOT EXISTS brd_rules (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  rule_key text NOT NULL,
  title text NOT NULL,
  category text NOT NULL DEFAULT 'general',
  requirement text NOT NULL,
  citation text,
  oracle_id text,
  surface text NOT NULL DEFAULT 'android',
  source text NOT NULL DEFAULT 'manifest' CHECK (source IN ('manifest', 'owner-decision', 'manual')),
  active boolean NOT NULL DEFAULT true,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, rule_key)
);
CREATE INDEX IF NOT EXISTS brd_rules_project ON brd_rules(project_id, active);

CREATE TABLE IF NOT EXISTS decision_cards (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  environment_id uuid REFERENCES environments(id) ON DELETE SET NULL,
  job_id uuid REFERENCES jobs(id) ON DELETE SET NULL,
  card_key text NOT NULL,
  title text NOT NULL,
  route text NOT NULL,
  state_id text NOT NULL,
  summary text NOT NULL,
  minimal_steps jsonb NOT NULL DEFAULT '[]'::jsonb,
  screenshot_ref text,
  api_observation jsonb,
  brd_citation text NOT NULL,
  choices jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'file-bug', 'accept-rule', 'deferred')),
  selected_choice text,
  owner_note text,
  created_rule_id uuid REFERENCES brd_rules(id) ON DELETE SET NULL,
  created_incident_id uuid REFERENCES incidents(id) ON DELETE SET NULL,
  answered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, card_key)
);
CREATE INDEX IF NOT EXISTS decision_cards_project_status ON decision_cards(project_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS quarantined_tests (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  environment_id uuid REFERENCES environments(id) ON DELETE SET NULL,
  job_id uuid REFERENCES jobs(id) ON DELETE SET NULL,
  test_key text NOT NULL,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('journey', 'defect-repro', 'integration-test')),
  format text NOT NULL CHECK (format IN ('maestro-yaml', 'flutter-dart')),
  device_profile text NOT NULL DEFAULT 'any',
  requires_auth boolean NOT NULL DEFAULT false,
  steps_count int NOT NULL DEFAULT 0,
  original_steps int,
  shrink_trials int,
  content text NOT NULL,
  replay_trials int NOT NULL DEFAULT 0,
  replay_passed int NOT NULL DEFAULT 0,
  replay_runs jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'quarantined' CHECK (status IN ('quarantined', 'verifying', 'verified', 'promoted', 'rejected')),
  promoted_path text,
  reviewer_note text,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, test_key)
);
CREATE INDEX IF NOT EXISTS quarantined_tests_project_status ON quarantined_tests(project_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS catalog_coverage (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  environment_id uuid REFERENCES environments(id) ON DELETE SET NULL,
  catalog_kind text NOT NULL CHECK (catalog_kind IN ('flutter-route', 'api-op', 'web-route')),
  item_key text NOT NULL,
  status text NOT NULL DEFAULT 'uncovered' CHECK (
    status IN ('uncovered', 'clean', 'error', 'redirected', 'requires-extra', '2xx', '4xx', '5xx', 'skipped')
  ),
  source text NOT NULL DEFAULT 'catalog',
  last_job_id uuid REFERENCES jobs(id) ON DELETE SET NULL,
  last_status_code int,
  duration_ms int,
  hit_count int NOT NULL DEFAULT 0,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, catalog_kind, item_key)
);
CREATE INDEX IF NOT EXISTS catalog_coverage_project_kind ON catalog_coverage(project_id, catalog_kind, status);
