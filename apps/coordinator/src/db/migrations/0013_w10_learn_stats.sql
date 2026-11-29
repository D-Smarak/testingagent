-- W10 X3.3: ranking statistics shared by every worker (plan Appendix F `learn_stats`; replaces per-worker
-- `.state/learn/*.json` once wired). One row per (scope, level, key); `n` is a (possibly decayed, so fractional)
-- evidence count and `mean` the count-weighted mean reward. Workers push deltas; the service pools them.
-- Forward-only and additive. Numbering: the lead assigned 0016 for W10; renumber at merge to keep the sequence
-- contiguous (`loadMigrations` refuses gaps).
CREATE TABLE IF NOT EXISTS learn_stats (
  scope text NOT NULL CHECK (length(scope) BETWEEN 1 AND 200),
  level text NOT NULL CHECK (level IN ('L0', 'L1', 'L2', 'L3', 'L4')),
  key text NOT NULL CHECK (length(key) BETWEEN 1 AND 300),
  n double precision NOT NULL DEFAULT 0 CHECK (n >= 0),
  mean double precision NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, level, key)
);
CREATE INDEX IF NOT EXISTS learn_stats_scope_level ON learn_stats(scope, level, n DESC);
