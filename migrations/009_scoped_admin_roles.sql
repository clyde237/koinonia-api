ALTER TABLE koinonia_admin_auth_users DROP CONSTRAINT IF EXISTS koinonia_admin_auth_users_role_check;
ALTER TABLE koinonia_admin_auth_users ADD CONSTRAINT koinonia_admin_auth_users_role_check
  CHECK (role IN ('owner', 'administrator', 'breakfast_editor', 'community_admin', 'community_animator'));

ALTER TABLE koinonia_events ADD COLUMN IF NOT EXISTS community_id text
  REFERENCES koinonia_communities(id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS koinonia_events_community_idx ON koinonia_events(community_id);
