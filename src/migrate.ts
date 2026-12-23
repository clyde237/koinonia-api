import { readFile } from 'node:fs/promises';
import { readConfig } from './config.js';
import { createDatabase } from './db.js';

const config = readConfig();
const pool = createDatabase(config, true);
try {
  await pool.query('CREATE TABLE IF NOT EXISTS koinonia_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const existing = await pool.query('SELECT name FROM koinonia_migrations');
  const applied = new Set((existing.rows as { name: string }[]).map(row => row.name));
  for (const name of ['001_profiles', '002_admins', '003_admin_auth', '004_breakfasts', '005_communities', '006_community_photo', '007_events', '008_breakfast_notifications', '009_scoped_admin_roles', '010_zernio_facebook', '011_suggestions', '012_media_jobs', '013_media_folders', '014_breakfast_daily_verse', '015_community_voice_and_moderation', '016_community_notifications', '017_facebook_publication_cancelled', '018_library_books_and_push_fixes', '019_breakfast_daily_verse_en']) {
    if (applied.has(name)) continue;
    const sql = await readFile(new URL(`../migrations/${name}.sql`, import.meta.url), 'utf8');
    await pool.transaction([
      { text: 'SELECT pg_advisory_xact_lock(827364112)' },
      { text: sql },
      { text: 'INSERT INTO koinonia_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING', parameters: [name] },
    ]);
  }
  console.log('Schémas des profils et de l’administration Koinonia prêts. L’identité est gérée par Neon Auth.');
} catch (error) {
  console.error('Migration impossible. Vérifiez la connexion et les droits de la branche de développement.', error instanceof Error ? error.message : ''); process.exitCode = 1;
}
