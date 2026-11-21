-- Milestone A4: read-only diagnoses, visual UX review cache, second free provider settings.
-- Diagnoses never change incident status; they are evidence attached to an incident. Only grounded fields
-- (citations verified against the real files by the worker) are stored as citations.
CREATE TABLE IF NOT EXISTS incident_diagnoses (
  id uuid PRIMARY KEY,
  incident_id uuid NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  job_id uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('grounded', 'ungrounded', 'inconclusive', 'model-unavailable', 'error')),
  verdict text NOT NULL CHECK (verdict IN ('root-cause', 'likely-cause', 'not-a-bug', 'inconclusive')),
  confidence text CHECK (confidence IN ('high', 'medium', 'low')),
  summary text NOT NULL DEFAULT '',
  root_cause text NOT NULL DEFAULT '',
  suggested_fix text NOT NULL DEFAULT '',
  citations jsonb NOT NULL DEFAULT '[]',
  rejected_citations jsonb NOT NULL DEFAULT '[]',
  log_quotes jsonb NOT NULL DEFAULT '[]',
  invariant text,
  model text,
  metrics jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (incident_id, job_id)
);
CREATE INDEX IF NOT EXISTS incident_diagnoses_incident ON incident_diagnoses(incident_id, created_at DESC);

-- Conclusive vision verdicts per screenshot hash and rubric version (saves free quota; 30-day reuse window).
CREATE TABLE IF NOT EXISTS ux_reviews (
  sha256 text NOT NULL,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  rubric_version int NOT NULL,
  verdict jsonb NOT NULL,
  model text,
  job_id uuid REFERENCES jobs(id) ON DELETE SET NULL,
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sha256, project_id, rubric_version)
);

-- Second free provider: disabled until the owner declares it and a live free-tier attestation passes.
INSERT INTO settings(key, value) VALUES ('modelProviders', '{"aistudio": {"enabled": false, "billing": "unknown", "models": {}}}'::jsonb) ON CONFLICT DO NOTHING;
