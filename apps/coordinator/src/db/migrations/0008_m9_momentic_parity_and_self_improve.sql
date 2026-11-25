-- M9: locator cache, execution memory, flake telemetry, Harness² v2 experiment ledger, interactive session commands,
-- cooperative shared/exclusive resource leases and LISTEN/NOTIFY change events. Additive: no applied migration changes.

CREATE TABLE IF NOT EXISTS locator_cache (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  surface text NOT NULL CHECK (surface IN ('web', 'flutter', 'android-native')),
  flow_key text NOT NULL,
  branch_name text NOT NULL DEFAULT 'default',
  step_intent_hash text NOT NULL,
  intent text NOT NULL,
  route_pattern text NOT NULL DEFAULT '*',
  primary_fingerprint jsonb NOT NULL,
  signal_weights jsonb NOT NULL,
  alternative_targets jsonb NOT NULL DEFAULT '[]'::jsonb,
  branch_conditions jsonb NOT NULL DEFAULT '[]'::jsonb,
  hit_count int NOT NULL DEFAULT 0,
  miss_count int NOT NULL DEFAULT 0,
  heal_count int NOT NULL DEFAULT 0,
  last_latency_ms int,
  last_healed_at timestamptz,
  last_used_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, surface, flow_key, branch_name, step_intent_hash)
);
CREATE INDEX IF NOT EXISTS locator_cache_flow ON locator_cache(project_id, surface, flow_key, branch_name);

CREATE TABLE IF NOT EXISTS execution_memory (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  surface text NOT NULL,
  route_pattern text NOT NULL DEFAULT '*',
  kind text NOT NULL CHECK (kind IN ('failed_locator', 'dismissed_overlay', 'false_positive_rule', 'route_quirk', 'anti_pattern', 'outcome_lesson')),
  fingerprint text NOT NULL,
  payload jsonb NOT NULL,
  hit_count int NOT NULL DEFAULT 1,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 days'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, surface, kind, fingerprint)
);
CREATE INDEX IF NOT EXISTS execution_memory_live ON execution_memory(project_id, surface, kind, expires_at);

CREATE TABLE IF NOT EXISTS flake_telemetry (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  job_id uuid REFERENCES jobs(id) ON DELETE SET NULL,
  surface text NOT NULL,
  route text,
  classification text NOT NULL CHECK (classification IN ('unreproducible', 'env-flake', 'test-drift-healable', 'transient-blocker')),
  fingerprint text NOT NULL,
  summary text NOT NULL,
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS flake_telemetry_project ON flake_telemetry(project_id, classification, created_at DESC);

CREATE TABLE IF NOT EXISTS experiment_runs (
  id uuid PRIMARY KEY,
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  experiment_key text NOT NULL,
  component text NOT NULL,
  hypothesis text NOT NULL,
  parent_experiment_id uuid REFERENCES experiment_runs(id) ON DELETE SET NULL,
  baseline_metrics jsonb NOT NULL,
  candidate_metrics jsonb NOT NULL,
  delta_summary jsonb NOT NULL,
  candidate_diff text,
  verdict text NOT NULL CHECK (verdict IN ('running', 'candidate_ready', 'adopted', 'rejected', 'pivoted')),
  reason text,
  promoted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS experiment_runs_key ON experiment_runs(experiment_key, created_at DESC);
CREATE INDEX IF NOT EXISTS experiment_runs_component ON experiment_runs(component, verdict, created_at DESC);

-- Interactive (MCP) session commands: the session itself is a running job, so policy, fencing and device leases apply.
CREATE TABLE IF NOT EXISTS session_commands (
  id uuid PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  seq int NOT NULL,
  command jsonb NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed', 'expired')),
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (job_id, seq)
);
CREATE INDEX IF NOT EXISTS session_commands_pending ON session_commands(job_id, status, seq);

-- Cooperative leases: many `shared` holders OR one `exclusive` owner per resource name. The single-name primary key
-- becomes a partial unique index for exclusive rows (existing inserts keep their exact semantics); shared rows are unique
-- per holder. Mixed-mode exclusion is serialized in code by a per-name transaction advisory lock (see routes/workers.ts)
-- and model-checked in specs/formal/CoordinatorLifecycle.tla (SharedExclusiveLeaseExclusion).
ALTER TABLE resource_leases ADD COLUMN IF NOT EXISTS lease_mode text NOT NULL DEFAULT 'exclusive' CHECK (lease_mode IN ('shared', 'exclusive'));
ALTER TABLE resource_leases ADD COLUMN IF NOT EXISTS holder_key text;
ALTER TABLE resource_leases DROP CONSTRAINT IF EXISTS resource_leases_pkey;
CREATE UNIQUE INDEX IF NOT EXISTS resource_leases_exclusive_name ON resource_leases(name) WHERE lease_mode = 'exclusive';
CREATE UNIQUE INDEX IF NOT EXISTS resource_leases_shared_holder ON resource_leases(name, holder_key) WHERE lease_mode = 'shared';
CREATE INDEX IF NOT EXISTS resource_leases_name ON resource_leases(name);

-- Change events for the coordinator EventBus (LISTEN ta_coordinator_events). Payloads carry identifiers and states only,
-- except small, already-redacted `step` job events; delivery happens at commit, so a woken lease query sees the row.
CREATE OR REPLACE FUNCTION ta_notify_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  payload jsonb;
BEGIN
  IF TG_TABLE_NAME = 'jobs' THEN
    IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NULL; END IF;
    payload := jsonb_build_object('t', 'job', 'id', NEW.id, 'p', NEW.project_id, 's', NEW.status, 'l', NEW.lane, 'e', NEW.engine);
  ELSIF TG_TABLE_NAME = 'job_events' THEN
    payload := jsonb_build_object('t', 'job_event', 'id', NEW.id, 'j', NEW.job_id, 'k', NEW.kind,
      'd', CASE WHEN NEW.kind IN ('step', 'started') AND octet_length(NEW.data::text) < 3500 THEN NEW.data END);
  ELSIF TG_TABLE_NAME = 'incidents' THEN
    payload := jsonb_build_object('t', 'incident', 'id', NEW.id, 'p', NEW.project_id, 's', NEW.status);
  ELSIF TG_TABLE_NAME = 'decision_cards' THEN
    payload := jsonb_build_object('t', 'decision_card', 'id', NEW.id, 'p', NEW.project_id, 's', NEW.status, 'op', TG_OP);
  ELSIF TG_TABLE_NAME = 'experiment_runs' THEN
    payload := jsonb_build_object('t', 'experiment', 'id', NEW.id, 'k', NEW.experiment_key, 's', NEW.verdict);
  ELSIF TG_TABLE_NAME = 'session_commands' THEN
    payload := jsonb_build_object('t', 'session_command', 'id', NEW.id, 'j', NEW.job_id, 's', NEW.status);
  ELSIF TG_TABLE_NAME = 'resource_leases' THEN
    payload := jsonb_build_object('t', 'lease', 'n', COALESCE(OLD.name, ''));
  ELSE
    RETURN NULL;
  END IF;
  PERFORM pg_notify('ta_coordinator_events', payload::text);
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS ta_notify_jobs ON jobs;
CREATE TRIGGER ta_notify_jobs AFTER INSERT OR UPDATE OF status ON jobs FOR EACH ROW EXECUTE FUNCTION ta_notify_change();
DROP TRIGGER IF EXISTS ta_notify_job_events ON job_events;
CREATE TRIGGER ta_notify_job_events AFTER INSERT ON job_events FOR EACH ROW EXECUTE FUNCTION ta_notify_change();
DROP TRIGGER IF EXISTS ta_notify_incidents ON incidents;
CREATE TRIGGER ta_notify_incidents AFTER INSERT OR UPDATE OF status ON incidents FOR EACH ROW EXECUTE FUNCTION ta_notify_change();
DROP TRIGGER IF EXISTS ta_notify_decision_cards ON decision_cards;
CREATE TRIGGER ta_notify_decision_cards AFTER INSERT OR UPDATE ON decision_cards FOR EACH ROW EXECUTE FUNCTION ta_notify_change();
DROP TRIGGER IF EXISTS ta_notify_experiment_runs ON experiment_runs;
CREATE TRIGGER ta_notify_experiment_runs AFTER INSERT OR UPDATE ON experiment_runs FOR EACH ROW EXECUTE FUNCTION ta_notify_change();
DROP TRIGGER IF EXISTS ta_notify_session_commands ON session_commands;
CREATE TRIGGER ta_notify_session_commands AFTER INSERT OR UPDATE OF status ON session_commands FOR EACH ROW EXECUTE FUNCTION ta_notify_change();
-- A released lease (job finished, expired lease swept) can unblock a waiting device/source job.
DROP TRIGGER IF EXISTS ta_notify_resource_leases ON resource_leases;
CREATE TRIGGER ta_notify_resource_leases AFTER DELETE ON resource_leases FOR EACH ROW EXECUTE FUNCTION ta_notify_change();
