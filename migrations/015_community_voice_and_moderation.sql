-- Ajoute la prise en charge des messages vocaux et de l'épinglage de modération dans les communautés
DO $$
BEGIN
  ALTER TABLE koinonia_community_messages
    ADD COLUMN IF NOT EXISTS audio_key text,
    ADD COLUMN IF NOT EXISTS audio_duration_ms integer,
    ADD COLUMN IF NOT EXISTS audio_mime text,
    ADD COLUMN IF NOT EXISTS pinned_at timestamptz,
    ADD COLUMN IF NOT EXISTS pinned_by text;

  CREATE INDEX IF NOT EXISTS koinonia_community_messages_pinned_idx
    ON koinonia_community_messages (community_id, pinned_at DESC)
    WHERE pinned_at IS NOT NULL;
END $$;
