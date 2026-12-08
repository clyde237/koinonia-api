DO $$
BEGIN
-- Dossiers virtuels hiérarchiques de la médiathèque (aucune modification des clés de stockage physiques)
CREATE TABLE IF NOT EXISTS koinonia_media_folders (
  id text PRIMARY KEY,
  name text NOT NULL,
  parent_id text REFERENCES koinonia_media_folders(id) ON DELETE SET NULL,
  created_by text REFERENCES koinonia_admin_auth_users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS koinonia_media_folders_parent_idx
  ON koinonia_media_folders (parent_id, name);

-- Association entre un média existant (clé de stockage) et son dossier courant (absent = Racine)
CREATE TABLE IF NOT EXISTS koinonia_media_folder_items (
  media_key text PRIMARY KEY,
  folder_id text NOT NULL REFERENCES koinonia_media_folders(id) ON DELETE CASCADE,
  updated_by text REFERENCES koinonia_admin_auth_users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS koinonia_media_folder_items_folder_idx
  ON koinonia_media_folder_items (folder_id);

-- Mémorisation facultative du dossier cible lors des imports asynchrones (ex: compression vidéo)
ALTER TABLE koinonia_media_jobs
  ADD COLUMN IF NOT EXISTS folder_id text;
END $$;
