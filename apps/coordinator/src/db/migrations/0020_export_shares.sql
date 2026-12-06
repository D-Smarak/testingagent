-- D-42 (2026-12-06): read-only, expiring, revocable share tokens for exported findings, runs and handoffs. Additive only.
-- The token is shown once and stored only as its sha256. `scope` is frozen at creation (explicit ids; a filter is
-- resolved then). Shares are served only to callers on this host (apps/coordinator/src/routes/exports.ts).
CREATE TABLE IF NOT EXISTS export_shares (
  id uuid PRIMARY KEY,
  label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 80),
  token_hash text UNIQUE NOT NULL,
  scope jsonb NOT NULL,
  data_class smallint NOT NULL DEFAULT 0 CHECK (data_class IN (0,1)),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  last_read_at timestamptz,
  read_count int NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS export_shares_created ON export_shares(created_at DESC);
