DO $$
BEGIN
  ALTER TABLE koinonia_facebook_publications
    DROP CONSTRAINT IF EXISTS koinonia_facebook_publications_status_check;

  ALTER TABLE koinonia_facebook_publications
    ADD CONSTRAINT koinonia_facebook_publications_status_check
    CHECK (status IN ('published', 'scheduled', 'failed', 'pending', 'cancelled'));
END $$;
