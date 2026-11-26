-- Per-session and project secrets (2026-11-26): instant credentials typed in the dashboard. Metadata only; the value
-- lives in OpenBao at bao_path (single field `value`) and never touches Postgres.
CREATE TABLE IF NOT EXISTS session_secrets (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60 AND name ~ '^[A-Za-z0-9 _.-]+$'),
  kind text NOT NULL CHECK (kind IN ('password', 'api-key', 'token', 'otp', 'other')),
  scope text NOT NULL CHECK (scope IN ('session', 'project')),
  bao_path text NOT NULL,
  job_id uuid REFERENCES jobs(id) ON DELETE SET NULL,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  last_used_at timestamptz,
  deleted_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS session_secrets_name_live ON session_secrets(project_id, lower(name)) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS session_secrets_job ON session_secrets(job_id) WHERE deleted_at IS NULL;
