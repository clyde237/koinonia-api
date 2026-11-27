import { Hono, type Context as HonoContext } from 'hono';
import { z } from 'zod';
import { adminPermissions, type Admin } from './admin.js';
import type { Database } from './db.js';
import {
  EventDomainError,
  createAdminEvent,
  deleteAdminEvent,
  findEventForAdmin,
  listAdminEvents,
  updateAdminEvent,
} from './events-repository.js';
import { serveR2Image } from './media-library.js';
import type { R2Storage } from './r2.js';

type Context = { Variables: { admin: Admin } };

const eventCreateSchema = z.object({
  title: z.string().trim().min(3, 'Le titre doit contenir au moins 3 caractères.').max(140),
  description: z.string().trim().min(1, 'Décrivez l’événement.').max(4000),
  eventDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date invalide (AAAA-MM-JJ).'),
  eventTime: z.string().trim().regex(/^\d{2}:\d{2}$/, 'Heure invalide (HH:mm).'),
  location: z.string().trim().min(2, 'Indiquez un lieu ou un lien de rencontre.').max(240),
  image: z.string().trim().max(512).nullable().optional(),
  status: z.enum(['draft', 'published']).optional(),
  featured: z.boolean().optional(),
  communityId: z.string().trim().regex(/^[a-z0-9-]{2,60}$/).nullable().optional(),
}).strict();

const eventPatchSchema = z.object({
  title: z.string().trim().min(3, 'Le titre doit contenir au moins 3 caractères.').max(140).optional(),
  description: z.string().trim().min(1, 'Décrivez l’événement.').max(4000).optional(),
  eventDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date invalide (AAAA-MM-JJ).').optional(),
  eventTime: z.string().trim().regex(/^\d{2}:\d{2}$/, 'Heure invalide (HH:mm).').optional(),
  location: z.string().trim().min(2, 'Indiquez un lieu ou un lien de rencontre.').max(240).optional(),
  image: z.string().trim().max(512).nullable().optional(),
  status: z.enum(['draft', 'published', 'archived']).optional(),
  featured: z.boolean().optional(),
  communityId: z.string().trim().regex(/^[a-z0-9-]{2,60}$/).nullable().optional(),
}).strict();

const featureSchema = z.object({
  featured: z.boolean(),
}).strict();

const restoreSchema = z.object({
  status: z.enum(['draft', 'published']).optional(),
}).strict();

function eventErrorResponse(c: HonoContext<Context>, error: unknown) {
  if (error instanceof EventDomainError) {
    return c.json({ error: error.message }, error.status as 400 | 403 | 404 | 409 | 500);
  }
  throw error;
}

export function adminEventsRoutes({
  pool,
  r2 = null,
}: {
  pool: Database;
  r2?: R2Storage | null;
}) {
  const router = new Hono<Context>();

  router.use('*', async (c, next) => {
    if (!adminPermissions(c.get('admin').role).includes('events:write')) {
      return c.json({ error: 'Vous n’avez pas accès à la gestion des événements.' }, 403);
    }
    await next();
  });

  router.get('/', async c => {
    return c.json(await listAdminEvents(pool, c.get('admin')));
  });

  router.on(['GET', 'HEAD'], '/:id/image', async c => {
    try {
      const row = await findEventForAdmin(pool, c.get('admin'), c.req.param('id'));
      return (await serveR2Image(c.req.raw, r2, row.image_key, { private: true }))
        ?? c.json({ error: 'Affiche introuvable.' }, 404);
    } catch (error) {
      return eventErrorResponse(c, error);
    }
  });

  router.post('/', async c => {
    const parsed = eventCreateSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? 'Vérifiez les informations de l’événement.' }, 400);
    }
    try {
      const created = await createAdminEvent(pool, r2, c.get('admin'), parsed.data);
      return c.json(created, 201);
    } catch (error) {
      return eventErrorResponse(c, error);
    }
  });

  router.patch('/:id', async c => {
    const parsed = eventPatchSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? 'Vérifiez les modifications de l’événement.' }, 400);
    }
    try {
      const updated = await updateAdminEvent(pool, r2, c.get('admin'), c.req.param('id'), parsed.data);
      return c.json(updated);
    } catch (error) {
      return eventErrorResponse(c, error);
    }
  });

  router.post('/:id/feature', async c => {
    if (!adminPermissions(c.get('admin').role).includes('events:feature')) {
      return c.json({ error: 'La mise à la une est réservée à l’administration.' }, 403);
    }
    const parsed = featureSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Précisez si l’événement doit être mis à la une.' }, 400);
    }
    try {
      const updated = await updateAdminEvent(pool, r2, c.get('admin'), c.req.param('id'), {
        featured: parsed.data.featured,
      });
      return c.json(updated);
    } catch (error) {
      return eventErrorResponse(c, error);
    }
  });

  router.post('/:id/archive', async c => {
    try {
      const updated = await updateAdminEvent(pool, r2, c.get('admin'), c.req.param('id'), {
        status: 'archived',
        featured: false,
      });
      return c.json(updated);
    } catch (error) {
      return eventErrorResponse(c, error);
    }
  });

  router.post('/:id/restore', async c => {
    const parsed = restoreSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: 'Statut de restauration invalide.' }, 400);
    }
    try {
      const updated = await updateAdminEvent(pool, r2, c.get('admin'), c.req.param('id'), {
        status: parsed.data.status ?? 'draft',
      });
      return c.json(updated);
    } catch (error) {
      return eventErrorResponse(c, error);
    }
  });

  router.delete('/:id', async c => {
    try {
      const id = c.req.param('id');
      await deleteAdminEvent(pool, id, c.get('admin'));
      return c.json({ deleted: id });
    } catch (error) {
      return eventErrorResponse(c, error);
    }
  });

  return router;
}
