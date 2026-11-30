DO $$
BEGIN
CREATE TABLE IF NOT EXISTS koinonia_breakfasts (
  id text PRIMARY KEY,
  title text NOT NULL,
  summary text NOT NULL DEFAULT '',
  body text NOT NULL DEFAULT '',
  prayer text NOT NULL DEFAULT '',
  author text NOT NULL DEFAULT 'Koinonia',
  scripture_ref text NOT NULL DEFAULT '',
  scripture_text text NOT NULL DEFAULT '',
  tags text[] NOT NULL DEFAULT '{}'::text[],
  format text NOT NULL CHECK (format IN ('video', 'text', 'both')),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('published', 'scheduled', 'draft', 'archived')),
  published_on date,
  publish_time text NOT NULL DEFAULT '06:00',
  duration_seconds integer NOT NULL DEFAULT 0 CHECK (duration_seconds >= 0),
  video_key text,
  audio_key text,
  pdf_key text,
  thumbnail_key text,
  cover_key text,
  video_size_bytes bigint NOT NULL DEFAULT 0 CHECK (video_size_bytes >= 0),
  video_original_bytes bigint NOT NULL DEFAULT 0 CHECK (video_original_bytes >= 0),
  created_by text REFERENCES koinonia_admin_auth_users(id) ON DELETE SET NULL,
  updated_by text REFERENCES koinonia_admin_auth_users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS koinonia_breakfasts_status_published_idx
  ON koinonia_breakfasts (status, published_on DESC NULLS LAST, created_at DESC);
END
$$;
