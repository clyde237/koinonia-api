import { Hono } from 'hono';
import { z } from 'zod';
import { classifyMedia, ensureVideoPoster, findVideoPoster, importLibraryStream, InvalidMediaError, libraryItem, MediaTooLargeError } from './media-library.js';
import { adminPermissions, type Admin } from './admin.js';
import type { R2Storage } from './r2.js';

export function adminMediaRoutes(storage: R2Storage | null) {
  const router = new Hono<{ Variables: { admin: Admin } }>();

  router.use('*', async (c, next) => {
    const perms = adminPermissions(c.get('admin').role);
    const canBreakfast = perms.includes('breakfasts:write');
    const canCommunityOrEventImage =
      (perms.includes('communities:write') || perms.includes('events:write')) &&
      (c.req.method === 'GET' || (c.req.method === 'POST' && c.req.query('kind') === 'image'));
    if (!canBreakfast && !canCommunityOrEventImage) {
      return c.json({ error: 'Accès à la médiathèque refusé.' }, 403);
    }
    if (!storage) return c.json({ error: 'Le stockage Cloudflare R2 est indisponible.' }, 503);
    await next();
  });

  router.get('/', async c => {
    const cursor = c.req.query('cursor');
    if (cursor && cursor.length > 4096) return c.json({ error: 'Page de médias invalide.' }, 400);
    const page = await storage!.listObjects(cursor || undefined);
    const canAccessAll = adminPermissions(c.get('admin').role).includes('breakfasts:write');
    const items = page.items.flatMap(object => {
      const item = libraryItem(object);
      return item && (canAccessAll || item.kind === 'image') ? [item] : [];
    });
    return c.json({ items, nextCursor: page.nextCursor });
  });

  router.get('/file', async c => {
    const key = c.req.query('key');
    const item = key && libraryItem({ key, size: 0 });
    const canAccessAll = adminPermissions(c.get('admin').role).includes('breakfasts:write');
    if (!key || !item || (!canAccessAll && item.kind !== 'image') || !await storage!.headObject(key)) {
      return c.json({ error: 'Média introuvable.' }, 404);
    }
    return c.redirect(await storage!.getSignedMediaUrl(key, { private: true, expiresIn: 900 }));
  });

  router.get('/poster', async c => {
    if (!adminPermissions(c.get('admin').role).includes('breakfasts:write')) {
      return c.json({ error: 'Accès aux vidéos refusé.' }, 403);
    }
    const key = c.req.query('key');
    if (!key || classifyMedia(key)?.kind !== 'video') return c.json({ error: 'Vidéo introuvable.' }, 404);
    const poster = await (c.req.query('generate') === '1' ? ensureVideoPoster : findVideoPoster)(storage!, key);
    if (!poster) return c.json({ error: 'Miniature indisponible.' }, 404);
    return c.redirect(await storage!.getSignedMediaUrl(poster, { private: true, expiresIn: 900 }));
  });

  router.post('/', async c => {
    if (c.req.header('Content-Type') !== 'application/octet-stream') {
      return c.json({ error: 'Sélectionnez un fichier à importer.' }, 415);
    }
    const filename = c.req.query('filename');
    const body = c.req.raw.body;
    if (!filename || !body) return c.json({ error: 'Sélectionnez un fichier à importer.' }, 400);
    const requestedKind = z.enum(['image', 'video', 'pdf', 'audio']).optional().safeParse(c.req.query('kind'));
    if (!requestedKind.success) return c.json({ error: 'Catégorie de média invalide.' }, 400);
    try {
      const length = c.req.header('Content-Length');
      return c.json(await importLibraryStream(storage!, filename, body, requestedKind.data, length ? Number(length) : undefined), 201);
    } catch (error) {
      if (error instanceof MediaTooLargeError) return c.json({ error: error.message }, 413);
      if (error instanceof InvalidMediaError) return c.json({ error: error.message }, 400);
      throw error;
    }
  });
  return router;
}
