DO $$
BEGIN
ALTER TABLE koinonia_communities
  ADD COLUMN IF NOT EXISTS photo_key text;

ALTER TABLE koinonia_communities
  DROP CONSTRAINT IF EXISTS koinonia_communities_color_check;
ALTER TABLE koinonia_communities
  ADD CONSTRAINT koinonia_communities_color_check
  CHECK (
    color IN ('mint', 'sand', 'blue', 'amber', 'rose', 'violet', 'teal', 'slate')
    OR color ~ '^#[0-9a-fA-F]{6}$'
  );
END
$$;
