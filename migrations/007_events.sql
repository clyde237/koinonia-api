DO $$
BEGIN
-- Événements Koinonia (brouillon, publié, archivé, avec unicité de la mise à la une parmi les publiés)
CREATE TABLE IF NOT EXISTS koinonia_events (
  id text PRIMARY KEY,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  event_date text NOT NULL CHECK (event_date ~ '^\d{4}-\d{2}-\d{2}$'),
  event_time text NOT NULL CHECK (event_time ~ '^\d{2}:\d{2}$'),
  location text NOT NULL,
  image_key text,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  featured boolean NOT NULL DEFAULT false,
  created_by text REFERENCES koinonia_admin_auth_users(id) ON DELETE SET NULL,
  updated_by text REFERENCES koinonia_admin_auth_users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT koinonia_events_featured_published_check CHECK (NOT featured OR status = 'published')
);

CREATE INDEX IF NOT EXISTS koinonia_events_status_date_idx
  ON koinonia_events (status, event_date ASC, event_time ASC);

CREATE UNIQUE INDEX IF NOT EXISTS koinonia_events_single_featured_idx
  ON koinonia_events (featured) WHERE featured = true;
END $$;
