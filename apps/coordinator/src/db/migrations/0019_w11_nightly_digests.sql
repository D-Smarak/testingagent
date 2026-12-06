-- W11 Y2.1: the morning digest of last night's staging runs (Markdown plus its structured form). Additive only.
-- One row per generated digest; `trigger` is 'schedule' (the coordinator's daily timer), 'cli' or 'dashboard'.
-- A scheduled digest is unique per UTC day, so restarts and concurrent coordinators never write it twice.
CREATE TABLE IF NOT EXISTS nightly_digests (
  id uuid PRIMARY KEY,
  digest_day date NOT NULL,
  trigger text NOT NULL CHECK (trigger IN ('schedule', 'cli', 'dashboard')),
  since_at timestamptz NOT NULL,
  until_at timestamptz NOT NULL,
  markdown text NOT NULL,
  summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS nightly_digests_scheduled_day ON nightly_digests(digest_day) WHERE trigger = 'schedule';
CREATE INDEX IF NOT EXISTS nightly_digests_recent ON nightly_digests(created_at DESC);
