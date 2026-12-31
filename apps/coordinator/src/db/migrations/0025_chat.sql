-- Chat messages of the dashboard, one conversation per row group (apps/coordinator/src/services/chat.ts). Additive only.
CREATE TABLE IF NOT EXISTS chat_messages(
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversation uuid NOT NULL,
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user','assistant')),
  text text NOT NULL,
  data jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_messages_conversation ON chat_messages(conversation, id);
CREATE INDEX IF NOT EXISTS chat_messages_project ON chat_messages(project_id, id);
