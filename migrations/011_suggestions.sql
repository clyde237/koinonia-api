DO $$
BEGIN
-- Suggestions et améliorations soumises par les testeurs sur le portail public bêta
CREATE TABLE IF NOT EXISTS koinonia_suggestions (
  id text PRIMARY KEY,
  reference_code text NOT NULL,
  target text NOT NULL CHECK (target IN ('app', 'admin', 'other')),
  kind text NOT NULL CHECK (kind IN ('bug', 'improvement')),
  description text NOT NULL,
  proposed_solution text NOT NULL DEFAULT '',
  image_key text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done')),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by text REFERENCES koinonia_admin_auth_users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS koinonia_suggestions_status_created_idx
  ON koinonia_suggestions (status, created_at DESC);
END $$;
