DO $$
BEGIN
  CREATE TABLE IF NOT EXISTS koinonia_book_categories (
    id text PRIMARY KEY,
    name text NOT NULL,
    slug text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now()
  );

  INSERT INTO koinonia_book_categories (id, name, slug) VALUES
    ('cat-foi', 'Foi', 'foi'),
    ('cat-priere', 'Prière', 'priere'),
    ('cat-vie-chretienne', 'Vie chrétienne', 'vie-chretienne'),
    ('cat-famille', 'Famille', 'famille'),
    ('cat-croissance', 'Croissance spirituelle', 'croissance-spirituelle'),
    ('cat-etude-biblique', 'Étude biblique', 'etude-biblique')
  ON CONFLICT DO NOTHING;

  CREATE TABLE IF NOT EXISTS koinonia_books (
    id text PRIMARY KEY,
    title text NOT NULL,
    author text NOT NULL DEFAULT '',
    description text NOT NULL DEFAULT '',
    access_type text NOT NULL DEFAULT 'free' CHECK (access_type IN ('free', 'paid')),
    price_fcfa integer NOT NULL DEFAULT 0 CHECK (price_fcfa >= 0),
    status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
    pdf_key text,
    cover_key text,
    page_count integer NOT NULL DEFAULT 0,
    text_pages jsonb NOT NULL DEFAULT '[]'::jsonb,
    created_by text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE INDEX IF NOT EXISTS koinonia_books_status_idx
    ON koinonia_books (status, updated_at DESC);

  CREATE TABLE IF NOT EXISTS koinonia_book_category_links (
    book_id text NOT NULL REFERENCES koinonia_books(id) ON DELETE CASCADE,
    category_id text NOT NULL REFERENCES koinonia_book_categories(id) ON DELETE CASCADE,
    PRIMARY KEY (book_id, category_id)
  );

  CREATE TABLE IF NOT EXISTS koinonia_book_purchases (
    book_id text NOT NULL REFERENCES koinonia_books(id) ON DELETE CASCADE,
    user_id text NOT NULL,
    status text NOT NULL DEFAULT 'paid' CHECK (status IN ('paid', 'revoked')),
    granted_by text,
    reference text,
    paid_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (book_id, user_id)
  );

  ALTER TABLE koinonia_breakfast_push_deliveries
    ADD COLUMN IF NOT EXISTS last_error text;

  ALTER TABLE koinonia_community_push_deliveries
    ADD COLUMN IF NOT EXISTS last_error text;

  CREATE OR REPLACE VIEW koinonia_breakfast_push_subscribers AS
    SELECT d.token, d.user_id
    FROM koinonia_breakfast_push_devices d
    JOIN koinonia_profiles p ON p.user_id = d.user_id
    WHERE COALESCE(p.data->>'breakfastNotifications', 'true') = 'true'
      AND COALESCE(to_jsonb(p)->>'status', 'active') = 'active';

  CREATE OR REPLACE VIEW koinonia_community_push_subscribers AS
    SELECT d.token, d.user_id, cm.community_id
    FROM koinonia_breakfast_push_devices d
    JOIN koinonia_profiles p ON p.user_id = d.user_id
    JOIN koinonia_community_members cm ON cm.user_id = d.user_id
    JOIN koinonia_communities c ON c.id = cm.community_id
    WHERE COALESCE(p.data->>'communityNotifications', 'true') = 'true'
      AND COALESCE(to_jsonb(p)->>'status', 'active') = 'active'
      AND cm.status = 'member'
      AND cm.notifications_enabled = true
      AND c.status = 'active';
END $$;
