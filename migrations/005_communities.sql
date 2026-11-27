DO $$
BEGIN
-- Étend les rôles administratifs pour inclure les administrateurs de communauté
ALTER TABLE koinonia_admin_auth_users
  DROP CONSTRAINT IF EXISTS koinonia_admin_auth_users_role_check;
ALTER TABLE koinonia_admin_auth_users
  ADD CONSTRAINT koinonia_admin_auth_users_role_check
  CHECK (role IN ('owner', 'administrator', 'breakfast_editor', 'community_admin', 'community_animator'));

IF EXISTS (
  SELECT 1 FROM information_schema.tables
  WHERE table_schema = 'public' AND table_name = 'koinonia_admins'
) THEN
  ALTER TABLE koinonia_admins
    DROP CONSTRAINT IF EXISTS koinonia_admins_role_check;
  ALTER TABLE koinonia_admins
    ADD CONSTRAINT koinonia_admins_role_check
    CHECK (role IN ('owner', 'administrator', 'breakfast_editor', 'community_admin', 'community_animator'));
END IF;

-- Enrichit les profils membres avec nom affiché, e-mail et statut de suspension plateforme
ALTER TABLE koinonia_profiles
  ADD COLUMN IF NOT EXISTS display_name text NOT NULL DEFAULT '';
ALTER TABLE koinonia_profiles
  ADD COLUMN IF NOT EXISTS email text NOT NULL DEFAULT '';
ALTER TABLE koinonia_profiles
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active';

ALTER TABLE koinonia_profiles
  DROP CONSTRAINT IF EXISTS koinonia_profiles_status_check;
ALTER TABLE koinonia_profiles
  ADD CONSTRAINT koinonia_profiles_status_check
  CHECK (status IN ('active', 'suspended'));

-- Communautés Koinonia (couleurs/icônes simples, validation admin obligatoire à l'adhésion)
CREATE TABLE IF NOT EXISTS koinonia_communities (
  id text PRIMARY KEY,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  category text NOT NULL DEFAULT 'Prière',
  color text NOT NULL DEFAULT 'mint' CHECK (color IN ('mint', 'sand', 'blue', 'amber')),
  read_only boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_by text REFERENCES koinonia_admin_auth_users(id) ON DELETE SET NULL,
  updated_by text REFERENCES koinonia_admin_auth_users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS koinonia_communities_status_idx
  ON koinonia_communities (status, created_at DESC);

-- Responsables web affectés à chaque communauté (pour le rôle community_admin)
CREATE TABLE IF NOT EXISTS koinonia_community_admins (
  community_id text NOT NULL REFERENCES koinonia_communities(id) ON DELETE CASCADE,
  admin_user_id text NOT NULL REFERENCES koinonia_admin_auth_users(id) ON DELETE CASCADE,
  assigned_by text REFERENCES koinonia_admin_auth_users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (community_id, admin_user_id)
);

CREATE INDEX IF NOT EXISTS koinonia_community_admins_admin_idx
  ON koinonia_community_admins (admin_user_id);

-- Adhésions et demandes d'adhésion des membres
CREATE TABLE IF NOT EXISTS koinonia_community_members (
  community_id text NOT NULL REFERENCES koinonia_communities(id) ON DELETE CASCADE,
  user_id text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'member', 'rejected', 'suspended')),
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'moderator')),
  decision_reason text NOT NULL DEFAULT '',
  decided_by text REFERENCES koinonia_admin_auth_users(id) ON DELETE SET NULL,
  decided_at timestamptz,
  notifications_enabled boolean NOT NULL DEFAULT true,
  last_read_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (community_id, user_id)
);

CREATE INDEX IF NOT EXISTS koinonia_community_members_user_idx
  ON koinonia_community_members (user_id, status);
CREATE INDEX IF NOT EXISTS koinonia_community_members_community_idx
  ON koinonia_community_members (community_id, status);

-- Messages et conversations des communautés
CREATE TABLE IF NOT EXISTS koinonia_community_messages (
  id text PRIMARY KEY,
  community_id text NOT NULL REFERENCES koinonia_communities(id) ON DELETE CASCADE,
  sender_user_id text,
  sender_admin_id text REFERENCES koinonia_admin_auth_users(id) ON DELETE SET NULL,
  sender_name text NOT NULL,
  sender_role text NOT NULL DEFAULT 'member' CHECK (sender_role IN ('admin', 'moderator', 'member')),
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS koinonia_community_messages_comm_idx
  ON koinonia_community_messages (community_id, created_at ASC);
END
$$;
