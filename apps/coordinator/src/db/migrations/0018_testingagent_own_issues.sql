-- D-42 (2026-12-06): issues of TestingAgent itself. A job that ended because of TestingAgent (worker exception, tool or
-- driver crash, device lease failure, unreachable target, model or sandbox error, timeout of our own step, lost worker)
-- is filed here, classification `testingagent-issue`, deduplicated by a fingerprint of kind + engine + code location
-- (or summary template). App findings stay in `incidents`; nothing here is about the app under test. Additive only.
CREATE TABLE IF NOT EXISTS testingagent_issues (
  id uuid PRIMARY KEY,
  fingerprint text UNIQUE NOT NULL CHECK (fingerprint ~ '^[a-f0-9]{64}$'),
  classification text NOT NULL DEFAULT 'testingagent-issue' CHECK (classification = 'testingagent-issue'),
  kind text NOT NULL CHECK (char_length(kind) BETWEEN 1 AND 40),
  engine text NOT NULL CHECK (char_length(engine) BETWEEN 1 AND 40),
  site text NOT NULL CHECK (char_length(site) BETWEEN 1 AND 240),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 240),
  last_error text NOT NULL DEFAULT '',
  state text NOT NULL DEFAULT 'new' CHECK (state IN ('new', 'labelled', 'fixing', 'fixed')),
  labels jsonb NOT NULL DEFAULT '[]',
  fixed_commit text CHECK (fixed_commit IS NULL OR fixed_commit ~ '^[0-9a-f]{7,40}$'),
  note text,
  occurrence_count int NOT NULL DEFAULT 1,
  reopen_count int NOT NULL DEFAULT 0,
  first_job_id uuid REFERENCES jobs(id) ON DELETE SET NULL,
  last_job_id uuid REFERENCES jobs(id) ON DELETE SET NULL,
  last_project_id uuid REFERENCES projects(id) ON DELETE SET NULL,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS testingagent_issues_open ON testingagent_issues(state, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS testingagent_issue_occurrences (
  id bigserial PRIMARY KEY,
  issue_id uuid NOT NULL REFERENCES testingagent_issues(id) ON DELETE CASCADE,
  job_id uuid REFERENCES jobs(id) ON DELETE CASCADE,
  error text NOT NULL DEFAULT '',
  seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS testingagent_issue_occurrences_issue ON testingagent_issue_occurrences(issue_id, seen_at DESC);
