DO $$
BEGIN
-- Tâches d'import et de compression média en arrière-plan
CREATE TABLE IF NOT EXISTS koinonia_media_jobs (
  id text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('image', 'video', 'pdf', 'audio')),
  filename text NOT NULL,
  status text NOT NULL CHECK (status IN ('queued', 'compressing', 'extracting_audio', 'extracting_thumbnail', 'uploading', 'completed', 'failed')),
  stage_label text NOT NULL DEFAULT '',
  progress integer NOT NULL DEFAULT 0 CHECK (progress >= 0 AND progress <= 100),
  media_key text,
  audio_key text,
  thumbnail_key text,
  duration_seconds integer NOT NULL DEFAULT 0,
  original_bytes bigint NOT NULL DEFAULT 0,
  compressed_bytes bigint NOT NULL DEFAULT 0,
  error_message text,
  created_by text REFERENCES koinonia_admin_auth_users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS koinonia_media_jobs_created_idx
  ON koinonia_media_jobs (created_at DESC);

-- Liaison entre une tâche vidéo en cours et un ou plusieurs Breakfasts en attente
CREATE TABLE IF NOT EXISTS koinonia_media_job_breakfasts (
  job_id text NOT NULL REFERENCES koinonia_media_jobs(id) ON DELETE CASCADE,
  breakfast_id text NOT NULL REFERENCES koinonia_breakfasts(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (job_id, breakfast_id)
);

CREATE INDEX IF NOT EXISTS koinonia_media_job_breakfasts_breakfast_idx
  ON koinonia_media_job_breakfasts (breakfast_id);
END $$;
