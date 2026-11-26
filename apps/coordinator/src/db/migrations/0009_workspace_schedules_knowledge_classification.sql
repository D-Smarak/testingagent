-- Momentic-parity workspace features (2026-11-26): dashboard-created calendar schedules, owner-authored knowledge
-- items that the explorers read, and failure classification with per-category triage actions. Additive only.

-- Schedules created in the dashboard (source='dashboard') are never disabled by a manifest sync. `calendar` holds
-- {frequency: hourly|daily|weekdays|weekly, time: 'HH:MM', timezone: IANA, weekday?: 0-6}; NULL keeps interval slots.
ALTER TABLE schedules ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manifest' CHECK (source IN ('manifest', 'dashboard'));
ALTER TABLE schedules ADD COLUMN IF NOT EXISTS calendar jsonb;
ALTER TABLE schedules ADD COLUMN IF NOT EXISTS created_by text;
-- Display fields for dashboard schedules (title, goal, platform, effort); the executable spec stays strict.
ALTER TABLE schedules ADD COLUMN IF NOT EXISTS meta jsonb NOT NULL DEFAULT '{}';

CREATE TABLE IF NOT EXISTS knowledge_items (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  category text NOT NULL CHECK (category IN ('terminology', 'rule', 'navigation', 'test-data', 'known-behavior')),
  term text NOT NULL CHECK (char_length(term) BETWEEN 1 AND 120),
  definition text NOT NULL CHECK (char_length(definition) BETWEEN 1 AND 2000),
  examples jsonb NOT NULL DEFAULT '[]',
  platform_scope text NOT NULL DEFAULT 'any' CHECK (platform_scope IN ('any', 'web', 'android', 'ios')),
  environment_scope text NOT NULL DEFAULT 'any',
  enabled boolean NOT NULL DEFAULT true,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, category, term)
);
CREATE INDEX IF NOT EXISTS knowledge_items_project ON knowledge_items(project_id, enabled);

-- Failure classification: what kind of failure a finding is, and the triage action the owner's rules map it to.
-- Actions never delete or hide a finding: fail = needs review, warn = shown as warning, heal = queued for test repair.
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS classification text
  CHECK (classification IN ('bug', 'application-change', 'test-authorship', 'test-setup', 'infra', 'testingagent-issue', 'other'));
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS classified_by text;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS triage_action text CHECK (triage_action IN ('fail', 'warn', 'heal'));
CREATE INDEX IF NOT EXISTS incidents_classification ON incidents(project_id, classification);
