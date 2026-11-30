DO $$
BEGIN
CREATE TABLE IF NOT EXISTS koinonia_admin_auth_users (
 id text PRIMARY KEY, name text NOT NULL, email text NOT NULL UNIQUE,
 email_verified boolean NOT NULL DEFAULT false, image text,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 role text NOT NULL DEFAULT 'breakfast_editor' CHECK (role IN ('owner','administrator','breakfast_editor')),
 banned boolean DEFAULT false, ban_reason text, ban_expires timestamptz,
 must_change_password boolean NOT NULL DEFAULT true, created_by text
);
CREATE UNIQUE INDEX IF NOT EXISTS koinonia_admin_auth_owner ON koinonia_admin_auth_users (role) WHERE role = 'owner';
CREATE TABLE IF NOT EXISTS koinonia_admin_auth_sessions (
 id text PRIMARY KEY, token text NOT NULL UNIQUE,
 user_id text NOT NULL REFERENCES koinonia_admin_auth_users(id) ON DELETE CASCADE,
 expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(), ip_address text, user_agent text, impersonated_by text
);
CREATE INDEX IF NOT EXISTS koinonia_admin_auth_sessions_user ON koinonia_admin_auth_sessions(user_id);
CREATE TABLE IF NOT EXISTS koinonia_admin_auth_accounts (
 id text PRIMARY KEY, account_id text NOT NULL, provider_id text NOT NULL,
 user_id text NOT NULL REFERENCES koinonia_admin_auth_users(id) ON DELETE CASCADE,
 access_token text, refresh_token text, id_token text,
 access_token_expires_at timestamptz, refresh_token_expires_at timestamptz, scope text, password text,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS koinonia_admin_auth_accounts_user ON koinonia_admin_auth_accounts(user_id);
CREATE TABLE IF NOT EXISTS koinonia_admin_auth_verifications (
 id text PRIMARY KEY, identifier text NOT NULL, value text NOT NULL, expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS koinonia_admin_auth_verification_identifier ON koinonia_admin_auth_verifications(identifier);
END
$$;
