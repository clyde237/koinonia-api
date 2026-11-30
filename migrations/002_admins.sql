DO $$
BEGIN
CREATE TABLE IF NOT EXISTS koinonia_admins (
  user_id text PRIMARY KEY,
  email text NOT NULL,
  name text NOT NULL,
  role text NOT NULL CHECK (role IN ('owner', 'administrator', 'breakfast_editor')),
  must_change_password boolean NOT NULL DEFAULT true,
  active boolean NOT NULL DEFAULT true,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS koinonia_admins_email ON koinonia_admins (lower(email));
CREATE UNIQUE INDEX IF NOT EXISTS koinonia_admins_owner ON koinonia_admins (role) WHERE role = 'owner';
END
$$;
