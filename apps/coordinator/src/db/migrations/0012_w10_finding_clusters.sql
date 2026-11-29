-- W10 X4.1: root-cause clusters, the evidence ladder (E0..E5 stored as 0..5) and one rank score on incidents.
-- Forward-only and additive. Every new incidents column is nullable with no default and no backfill: rows written
-- before W10 keep their meaning (evidence_level NULL = "not ranked", never shown as a board card).
-- Numbering: the W10 lead assigns the final number at merge (planned 0017); `loadMigrations` refuses gaps, so this
-- branch uses the next free number.
CREATE TABLE IF NOT EXISTS finding_clusters (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  -- `clusterKey()` from packages/contracts/src/finding-rank.ts: c1:<fnv1a64 of family|route shape|message|top frame>.
  cluster_key text NOT NULL CHECK (cluster_key ~ '^c[0-9]+:[0-9a-f]{16}$'),
  family text NOT NULL,
  route_shape text NOT NULL,
  title text NOT NULL,
  evidence_level smallint NOT NULL DEFAULT 0 CHECK (evidence_level BETWEEN 0 AND 5),
  rank_score double precision NOT NULL DEFAULT 0 CHECK (rank_score >= 0),
  representative_incident_id uuid REFERENCES incidents(id) ON DELETE SET NULL,
  member_count integer NOT NULL DEFAULT 0 CHECK (member_count >= 0),
  routes text[] NOT NULL DEFAULT '{}',
  devices text[] NOT NULL DEFAULT '{}',
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, cluster_key)
);
CREATE INDEX IF NOT EXISTS finding_clusters_board ON finding_clusters(project_id, rank_score DESC) WHERE evidence_level >= 2;

ALTER TABLE incidents ADD COLUMN IF NOT EXISTS cluster_id uuid REFERENCES finding_clusters(id) ON DELETE SET NULL;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS evidence_level smallint CHECK (evidence_level IS NULL OR evidence_level BETWEEN 0 AND 5);
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS rank_score double precision CHECK (rank_score IS NULL OR rank_score >= 0);
CREATE INDEX IF NOT EXISTS incidents_cluster ON incidents(cluster_id) WHERE cluster_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS incidents_evidence_level ON incidents(project_id, evidence_level) WHERE evidence_level IS NOT NULL;
