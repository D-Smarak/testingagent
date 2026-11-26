-- Uploaded Android builds (apk-import): the file lives in the evidence bucket under builds/<id>/..., the apk-import job
-- verifies it on the worker. Additive only. (Numbering: 0010 is session secrets.)
CREATE TABLE IF NOT EXISTS build_uploads (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  file_name text NOT NULL,
  size_bytes bigint NOT NULL,
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  object_key text NOT NULL,
  status text NOT NULL DEFAULT 'uploaded' CHECK (status IN ('uploaded', 'verifying', 'ready', 'rejected')),
  job_id uuid REFERENCES jobs(id) ON DELETE SET NULL,
  reason text,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS build_uploads_project ON build_uploads(project_id, created_at DESC);
