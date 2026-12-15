DO $$
BEGIN
  CREATE TABLE IF NOT EXISTS koinonia_community_push_deliveries (
    message_id text NOT NULL REFERENCES koinonia_community_messages(id) ON DELETE CASCADE,
    token text NOT NULL REFERENCES koinonia_breakfast_push_devices(token) ON DELETE CASCADE,
    community_id text NOT NULL REFERENCES koinonia_communities(id) ON DELETE CASCADE,
    user_id text NOT NULL,
    queued_at timestamptz NOT NULL DEFAULT now(),
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    attempts smallint NOT NULL DEFAULT 0,
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'submitted', 'done')),
    ticket_id text,
    PRIMARY KEY (message_id, token)
  );

  CREATE INDEX IF NOT EXISTS koinonia_community_push_due_idx
    ON koinonia_community_push_deliveries (next_attempt_at)
    WHERE state <> 'done';

  CREATE OR REPLACE VIEW koinonia_community_push_subscribers AS
    SELECT d.token, d.user_id, cm.community_id
    FROM koinonia_breakfast_push_devices d
    JOIN koinonia_profiles p ON p.user_id = d.user_id
    JOIN koinonia_community_members cm ON cm.user_id = d.user_id
    JOIN koinonia_communities c ON c.id = cm.community_id
    WHERE p.onboarding_completed_at IS NOT NULL
      AND COALESCE(p.data->>'communityNotifications', 'true') = 'true'
      AND COALESCE(to_jsonb(p)->>'status', 'active') = 'active'
      AND cm.status = 'member'
      AND cm.notifications_enabled = true
      AND c.status = 'active';

  EXECUTE $fn$
    CREATE OR REPLACE FUNCTION koinonia_queue_community_push() RETURNS trigger
    LANGUAGE plpgsql AS $body$
    BEGIN
      INSERT INTO koinonia_community_push_deliveries (message_id, token, community_id, user_id)
      SELECT NEW.id, s.token, NEW.community_id, s.user_id
      FROM koinonia_community_push_subscribers s
      WHERE s.community_id = NEW.community_id
        AND (NEW.sender_user_id IS NULL OR s.user_id <> NEW.sender_user_id)
      ON CONFLICT (message_id, token) DO NOTHING;
      RETURN NEW;
    END;
    $body$;
  $fn$;

  DROP TRIGGER IF EXISTS koinonia_community_push_on_message ON koinonia_community_messages;
  CREATE TRIGGER koinonia_community_push_on_message
  AFTER INSERT ON koinonia_community_messages
  FOR EACH ROW EXECUTE FUNCTION koinonia_queue_community_push();
END $$;
