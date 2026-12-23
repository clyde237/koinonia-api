DO $$
BEGIN
  ALTER TABLE koinonia_breakfasts
    ADD COLUMN IF NOT EXISTS daily_verse_ref_en text NOT NULL DEFAULT '';
END $$;
