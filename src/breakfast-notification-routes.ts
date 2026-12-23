import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { Database } from './db.js';

const deviceSchema = z.object({
  token: z.string().max(180).regex(/^(?:Expo|Exponent)PushToken\[[A-Za-z0-9_-]+\]$/),
}).strict();

async function handleNotificationPreferencePatch(
  c: Context<{ Variables: { userId: string } }>,
  pool: Database,
  preferenceKey: 'breakfastNotifications' | 'communityNotifications',
) {
  const data = z.object({ enabled: z.boolean() }).strict().safeParse(await c.req.json().catch(() => null));
  if (!data.success) return c.json({ error: 'Préférence invalide.' }, 400);
  const result = await pool.query(
    `UPDATE koinonia_profiles SET data = data || jsonb_build_object('${preferenceKey}', $2::boolean), updated_at = now() WHERE user_id = $1`,
    [c.get('userId'), data.data.enabled],
  );
  if (!result.rowCount) return c.json({ error: 'Profil introuvable.' }, 404);
  return c.json({ enabled: data.data.enabled });
}

export function communityNotificationRoutes(pool: Database) {
  const app = new Hono<{ Variables: { userId: string } }>();
  app.patch('/preference', c => handleNotificationPreferencePatch(c, pool, 'communityNotifications'));
  return app;
}

export function breakfastNotificationRoutes(pool: Database) {
  const app = new Hono<{ Variables: { userId: string } }>();

  app.patch('/preference', c => handleNotificationPreferencePatch(c, pool, 'breakfastNotifications'));

  app.put('/device', async c => {
    const data = deviceSchema.safeParse(await c.req.json().catch(() => null));
    if (!data.success) return c.json({ error: 'Identifiant de notification invalide.' }, 400);
    const result = await pool.query(
      `WITH ensured_profile AS (
         INSERT INTO koinonia_profiles (user_id, data, onboarding_step)
         VALUES ($2, '{}'::jsonb, 0)
         ON CONFLICT (user_id) DO NOTHING
       )
       INSERT INTO koinonia_breakfast_push_devices (token, user_id)
       VALUES ($1, $2)
       ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id`,
      [data.data.token, c.get('userId')],
    );
    if (!result.rowCount) return c.json({ error: 'Impossible d’enregistrer cet appareil.' }, 500);
    return c.json({ registered: true });
  });

  app.delete('/device', async c => {
    const data = deviceSchema.safeParse(await c.req.json().catch(() => null));
    if (!data.success) return c.json({ error: 'Identifiant de notification invalide.' }, 400);
    await pool.query('DELETE FROM koinonia_breakfast_push_devices WHERE user_id = $1 AND token = $2',
      [c.get('userId'), data.data.token]);
    return c.json({ removed: true });
  });

  return app;
}
