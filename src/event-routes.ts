import { Hono } from 'hono';
import type { Database } from './db.js';
import { findEventById, listMobileEvents } from './events-repository.js';
import { serveR2Image } from './media-library.js';
import type { R2Storage } from './r2.js';

export function mobileEventRoutes({
  pool,
  r2 = null,
}: {
  pool: Database;
  r2?: R2Storage | null;
}) {
  const router = new Hono();

  router.use('*', async (c, next) => {
    if (!c.req.path.endsWith('/image')) c.header('Cache-Control', 'no-store');
    await next();
  });

  // Catalogue public des prochains événements publiés (à la une en premier).
  router.get('/', async c => {
    return c.json(await listMobileEvents(pool));
  });

  // Affiche facultative d'un événement publié (lecture publique comme les miniatures Breakfast).
  router.on(['GET', 'HEAD'], '/:id/image', async c => {
    const row = await findEventById(pool, c.req.param('id'));
    if (!row || row.status !== 'published') {
      return c.json({ error: 'Affiche introuvable.' }, 404);
    }
    return (await serveR2Image(c.req.raw, r2, row.image_key))
      ?? c.json({ error: 'Affiche introuvable.' }, 404);
  });

  return router;
}
