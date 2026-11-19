-- Phase A / A1: environments, per-device package grants, v2 incident fingerprints,
-- per-probe assertions, audit events and evidence retention classes. Additive only:
-- no existing row is deleted, and every pre-Phase-A artifact is marked never-prune.
ALTER TABLE projects ADD COLUMN schema_version int NOT NULL DEFAULT 1;

CREATE TABLE environments(
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  name text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  kind text NOT NULL CHECK (kind IN ('local','staging','production')),
  config jsonb NOT NULL,
  config_sha256 text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(project_id,name));

ALTER TABLE jobs
  ADD COLUMN environment_id uuid REFERENCES environments,
  ADD COLUMN surface text,
  ADD COLUMN target_id text,
  ADD COLUMN scenario_id text,
  ADD COLUMN idempotency_key text,
  ADD COLUMN parent_job_id uuid REFERENCES jobs,
  ADD COLUMN policy_snapshot jsonb,
  ADD COLUMN lane text;
CREATE UNIQUE INDEX jobs_idempotency ON jobs(project_id,idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX jobs_environment_created ON jobs(environment_id,created_at);

ALTER TABLE devices
  ADD COLUMN platform text NOT NULL DEFAULT 'android' CHECK (platform IN ('android','ios')),
  ADD COLUMN kind text NOT NULL DEFAULT 'physical' CHECK (kind IN ('physical','emulator','simulator')),
  ADD COLUMN profile text,
  ADD COLUMN avd_name text;

-- Mirrors ANDROID_PACKAGE_ALLOWLIST in packages/contracts/src/android.ts. Widening it needs a reviewed migration.
CREATE TABLE device_package_grants(
  device_id text NOT NULL REFERENCES devices ON DELETE CASCADE,
  package_name text NOT NULL CHECK (package_name IN ('internal.testingagent.pilot','com.nepolive.nepo_live.dev','com.nepolive.nepo_live.stg')),
  granted_by text NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(device_id,package_name));
-- Every Phase 1 device was authorized for the pilot; preserve exactly that and nothing more.
INSERT INTO device_package_grants(device_id,package_name,granted_by)
  SELECT id,'internal.testingagent.pilot','migration:0002-phase1-preserve' FROM devices ON CONFLICT DO NOTHING;

ALTER TABLE incidents
  ADD COLUMN fingerprint_version int NOT NULL DEFAULT 1,
  ADD COLUMN environment_id uuid REFERENCES environments,
  ADD COLUMN surface text,
  ADD COLUMN location text,
  ADD COLUMN device_profile text,
  ADD COLUMN defect_class text,
  ADD COLUMN signature text,
  ADD COLUMN probe_key text,
  ADD COLUMN severity text CHECK (severity IN ('P0','P1','P2','P3')),
  ADD COLUMN occurrence_count int NOT NULL DEFAULT 1,
  ADD COLUMN first_seen_at timestamptz,
  ADD COLUMN last_seen_at timestamptz,
  ADD COLUMN last_job_id uuid REFERENCES jobs,
  ADD COLUMN resolved_by_job_id uuid REFERENCES jobs,
  ADD COLUMN reopen_count int NOT NULL DEFAULT 0;
UPDATE incidents SET first_seen_at=created_at,last_seen_at=updated_at;
ALTER TABLE incidents ALTER COLUMN first_seen_at SET DEFAULT now(), ALTER COLUMN last_seen_at SET DEFAULT now();
CREATE INDEX incidents_open_probe ON incidents(probe_key) WHERE status<>'resolved';

CREATE TABLE job_assertions(
  id bigserial PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES jobs,
  probe_key text NOT NULL,
  status text NOT NULL CHECK (status IN ('passed','failed','blocked','skipped')),
  fingerprint text,
  details jsonb NOT NULL DEFAULT '{}',
  recorded_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX job_assertions_probe ON job_assertions(probe_key,recorded_at);
CREATE INDEX job_assertions_job ON job_assertions(job_id);

CREATE TABLE incident_occurrences(
  id bigserial PRIMARY KEY,
  incident_id uuid NOT NULL REFERENCES incidents,
  job_id uuid NOT NULL REFERENCES jobs,
  seen_at timestamptz NOT NULL DEFAULT now(),
  summary jsonb NOT NULL DEFAULT '{}');

CREATE TABLE audit_events(
  id bigserial PRIMARY KEY,
  actor text NOT NULL,
  action text NOT NULL,
  subject text,
  data jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now());

ALTER TABLE artifacts
  ADD COLUMN retention_class text NOT NULL DEFAULT 'standard' CHECK (retention_class IN ('standard','incident','phase1-preserved')),
  ADD COLUMN pruned_at timestamptz;
UPDATE artifacts SET retention_class='phase1-preserved';

INSERT INTO settings(key,value) VALUES('execution','{"productionEnabled":false}') ON CONFLICT DO NOTHING;
