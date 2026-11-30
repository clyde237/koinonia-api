DO $$
BEGIN
  CREATE TABLE IF NOT EXISTS koinonia_facebook_settings (
    id text PRIMARY KEY DEFAULT 'default',
    account_id text,
    page_id text,
    page_name text,
    updated_by text,
    updated_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS koinonia_facebook_publications (
    id text PRIMARY KEY,
    breakfast_id text REFERENCES koinonia_breakfasts(id) ON DELETE SET NULL,
    format_kind text NOT NULL CHECK (format_kind IN ('video', 'reading', 'manual')),
    zernio_post_id text,
    account_id text,
    page_id text,
    platform_post_id text,
    platform_post_url text,
    content text NOT NULL DEFAULT '',
    media_type text NOT NULL DEFAULT 'none' CHECK (media_type IN ('none', 'image', 'video')),
    status text NOT NULL CHECK (status IN ('published', 'scheduled', 'failed', 'pending')),
    error_message text,
    scheduled_for timestamptz,
    published_at timestamptz,
    created_by text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE UNIQUE INDEX IF NOT EXISTS koinonia_facebook_publications_breakfast_kind_uidx
    ON koinonia_facebook_publications (breakfast_id, format_kind)
    WHERE breakfast_id IS NOT NULL;

  CREATE INDEX IF NOT EXISTS koinonia_facebook_publications_created_idx
    ON koinonia_facebook_publications (created_at DESC);

  CREATE INDEX IF NOT EXISTS koinonia_facebook_publications_breakfast_idx
    ON koinonia_facebook_publications (breakfast_id)
    WHERE breakfast_id IS NOT NULL;
END
$$;
