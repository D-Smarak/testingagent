-- C1 (2026-11-29): `developer` API tokens. Additive only. Created and revoked by an admin; the token itself is shown once
-- and stored only as its sha256 (like worker tokens). A developer token reads results and starts observe-class checks;
-- what it may call is the allowlist in apps/coordinator/src/auth/developer.ts (deny by default).
CREATE TABLE IF NOT EXISTS developer_tokens (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60 AND name ~ '^[A-Za-z0-9][A-Za-z0-9_.-]*$'),
  token_hash text UNIQUE NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  revoked_at timestamptz
);
