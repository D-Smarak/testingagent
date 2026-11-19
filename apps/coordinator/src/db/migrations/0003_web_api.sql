-- Phase A / A2: coverage of routes/screens/operations and the API operation inventory.
CREATE TABLE screen_coverage(
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  environment_id uuid NOT NULL REFERENCES environments ON DELETE CASCADE,
  surface text NOT NULL,
  location text NOT NULL,
  device_profile text NOT NULL DEFAULT 'any',
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_visited_at timestamptz,
  visit_count int NOT NULL DEFAULT 0,
  last_job_id uuid REFERENCES jobs,
  last_source_commit text,
  content_hash text,
  last_finding_at timestamptz,
  discovered_by text NOT NULL CHECK (discovered_by IN ('seed','explorer','scenario','registry','schema')),
  PRIMARY KEY(project_id,environment_id,surface,location,device_profile));

CREATE TABLE api_operations(
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  environment_id uuid NOT NULL REFERENCES environments ON DELETE CASCADE,
  method text NOT NULL,
  path_template text NOT NULL,
  source text NOT NULL CHECK (source IN ('live-schema','committed-spec','admin-client','flutter-client')),
  source_ref text,
  schema_sha256 text,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(project_id,environment_id,method,path_template,source));
