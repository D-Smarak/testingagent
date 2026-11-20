-- Wave 1 (B1): tiered free model pools with coordinator-owned failover.
-- Every provider attempt (including failed and failed-over ones) stays in model_usage.
ALTER TABLE model_usage ADD COLUMN IF NOT EXISTS tier text;
ALTER TABLE model_usage ADD COLUMN IF NOT EXISTS attempt int;
ALTER TABLE model_usage ADD COLUMN IF NOT EXISTS outcome text;
CREATE INDEX IF NOT EXISTS model_usage_created ON model_usage(created_at);
-- Seed pools with the role models that were already live-probed; more candidates are promoted with `testingagent models probe`.
INSERT INTO settings(key,value) VALUES('modelTiers', jsonb_build_object(
  'tiers', jsonb_build_object(
    'light', COALESCE((SELECT jsonb_build_array(value->>'triage') FROM settings WHERE key='models' AND value ? 'triage'), '[]'::jsonb),
    'standard', '[]'::jsonb,
    'deep', COALESCE((SELECT jsonb_build_array(value->>'coding') FROM settings WHERE key='models' AND value ? 'coding'), '[]'::jsonb),
    'vision', COALESCE((SELECT jsonb_build_array(value->>'vision') FROM settings WHERE key='models' AND value ? 'vision'), '[]'::jsonb)),
  'cooldownSeconds', 600, 'probeMaxAgeDays', 14)) ON CONFLICT DO NOTHING;
INSERT INTO settings(key,value) VALUES('modelProbes', '{}'::jsonb) ON CONFLICT DO NOTHING;
