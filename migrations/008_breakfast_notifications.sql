CREATE TABLE IF NOT EXISTS koinonia_breakfast_push_devices (
  token text PRIMARY KEY,
  user_id text NOT NULL REFERENCES koinonia_profiles(user_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS koinonia_breakfast_push_deliveries (
  breakfast_id text NOT NULL REFERENCES koinonia_breakfasts(id) ON DELETE CASCADE,
  token text NOT NULL REFERENCES koinonia_breakfast_push_devices(token) ON DELETE CASCADE,
  user_id text NOT NULL,
  queued_at timestamptz NOT NULL DEFAULT now(),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  attempts smallint NOT NULL DEFAULT 0,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'submitted', 'done')),
  ticket_id text,
  PRIMARY KEY (breakfast_id, token)
);

CREATE INDEX IF NOT EXISTS koinonia_breakfast_push_due_idx
  ON koinonia_breakfast_push_deliveries (next_attempt_at)
  WHERE state <> 'done';

CREATE OR REPLACE VIEW koinonia_breakfast_push_subscribers AS
  SELECT d.token, d.user_id
  FROM koinonia_breakfast_push_devices d
  JOIN koinonia_profiles p ON p.user_id = d.user_id
  WHERE p.onboarding_completed_at IS NOT NULL
    AND COALESCE(p.data->>'breakfastNotifications', 'true') = 'true'
    AND COALESCE(to_jsonb(p)->>'status', 'active') = 'active';

CREATE OR REPLACE FUNCTION koinonia_queue_breakfast_push() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> 'published' OR (TG_OP = 'UPDATE' AND OLD.status = 'published') THEN
    RETURN NEW;
  END IF;
  INSERT INTO koinonia_breakfast_push_deliveries (breakfast_id, token, user_id)
  SELECT NEW.id, token, user_id FROM koinonia_breakfast_push_subscribers
  ON CONFLICT (breakfast_id, token) DO NOTHING;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS koinonia_breakfast_push_on_publish ON koinonia_breakfasts;
CREATE TRIGGER koinonia_breakfast_push_on_publish
AFTER INSERT OR UPDATE OF status ON koinonia_breakfasts
FOR EACH ROW EXECUTE FUNCTION koinonia_queue_breakfast_push();
