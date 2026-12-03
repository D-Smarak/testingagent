-- W10 X7.2 parameter registry: versioned tuning values inside the locked bounds file
-- (`scripts/harness2/w10-tuning-bounds.json`). Forward-only and additive. History is never rewritten: an apply or a
-- rollback appends a version (a rollback names the version it restores). Reward weights are not registrable here.
-- Under the P-1 safe default an adopted version is an owner card (`status = 'awaiting-owner'`), not live config.

CREATE TABLE IF NOT EXISTS tuning_param_versions (
  id uuid PRIMARY KEY,
  component text NOT NULL CHECK (component ~ '^[a-z0-9][a-z0-9._-]{0,59}$'),
  version int NOT NULL CHECK (version >= 0),
  parent_version int CHECK (parent_version IS NULL OR parent_version >= 0),
  rollback_of int CHECK (rollback_of IS NULL OR rollback_of >= 0),
  bounds_version text NOT NULL CHECK (length(bounds_version) BETWEEN 1 AND 80),
  bounds_sha256 text NOT NULL CHECK (bounds_sha256 ~ '^[a-f0-9]{64}$'),
  "values" jsonb NOT NULL CHECK (jsonb_typeof("values") = 'object'),
  status text NOT NULL DEFAULT 'awaiting-owner' CHECK (status IN ('defaults', 'awaiting-owner', 'approved', 'live', 'rejected', 'rolled-back')),
  tier text NOT NULL DEFAULT 'S' CHECK (tier IN ('S', 'F', 'D')),
  reason text NOT NULL DEFAULT '' CHECK (length(reason) <= 400),
  experiment_id uuid REFERENCES experiment_runs(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (component, version)
);
CREATE INDEX IF NOT EXISTS tuning_param_versions_latest ON tuning_param_versions(component, version DESC);
