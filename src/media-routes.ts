import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { adminPermissions, type Admin } from './admin.js';
import type { Database } from './db.js';
import { createMediaJob, findMediaJob, listMediaJobs, updateMediaJob } from './media-jobs.js';
import {
  assertFolderExists,
  assignMediaFolder,
  attachFolderIdsToItems,
  createMediaFolder,
  deleteMediaFolder,
  listMediaFolderCatalogue,
  MediaFolderError,
  moveMediaItemsToFolder,
  rememberMediaJobFolder,
  resolveMediaJobFolder,
  updateMediaFolder,
} from './media-folders.js';
import {
  classifyMedia,
  ensureVideoPoster,
  findVideoPoster,
  importLibraryFileAsync,
  importLibraryStream,
  InvalidMediaError,
  libraryItem,
  MediaTooLargeError,
} from './media-library.js';
import type { R2Storage } from './r2.js';

export function adminMediaRoutes(storage: R2Storage | null, pool?: Database | null) {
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
    if (!storage) return c.json({ error: 'Le stockage média est indisponible.' }, 503);
    await next();
  });

  router.get('/', async c => {
    const cursor = c.req.query('cursor');
    if (cursor && cursor.length > 4096) return c.json({ error: 'Page de médias invalide.' }, 400);
    const [page, catalogue] = await Promise.all([
      storage!.listObjects(cursor || undefined),
      listMediaFolderCatalogue(pool),
    ]);
    const canAccessAll = adminPermissions(c.get('admin').role).includes('breakfasts:write');
    const rawItems = page.items.flatMap(object => {
      const item = libraryItem(object);
      return item && (canAccessAll || item.kind === 'image') ? [item] : [];
    });
    const items = attachFolderIdsToItems(rawItems, catalogue.placements);
    return c.json({ items, folders: catalogue.folders, nextCursor: page.nextCursor });
  });

  router.post('/folders', async c => {
    if (!adminPermissions(c.get('admin').role).includes('breakfasts:write')) {
      return c.json({ error: 'Accès refusé.' }, 403);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = z.object({
      name: z.string(),
      parentId: z.string().trim().min(1).max(128).nullable().optional(),
    }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'Paramètres de dossier invalides.' }, 400);
    try {
      const folder = await createMediaFolder(pool, {
        name: parsed.data.name,
        parentId: parsed.data.parentId ?? null,
        createdBy: c.get('admin').user_id,
      });
      return c.json({ folder }, 201);
    } catch (error) {
      if (error instanceof MediaFolderError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });

  router.patch('/folders/:id', async c => {
    if (!adminPermissions(c.get('admin').role).includes('breakfasts:write')) {
      return c.json({ error: 'Accès refusé.' }, 403);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = z.object({
      name: z.string().optional(),
      parentId: z.string().trim().min(1).max(128).nullable().optional(),
    }).refine(data => data.name !== undefined || data.parentId !== undefined, {
      message: 'Aucune modification fournie.',
    }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'Paramètres de dossier invalides.' }, 400);
    try {
      const folder = await updateMediaFolder(pool, c.req.param('id'), parsed.data);
      return c.json({ folder });
    } catch (error) {
      if (error instanceof MediaFolderError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });

  router.delete('/folders/:id', async c => {
    if (!adminPermissions(c.get('admin').role).includes('breakfasts:write')) {
      return c.json({ error: 'Accès refusé.' }, 403);
    }
    try {
      const result = await deleteMediaFolder(pool, c.req.param('id'));
      return c.json(result);
    } catch (error) {
      if (error instanceof MediaFolderError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });

  router.post('/move', async c => {
    if (!adminPermissions(c.get('admin').role).includes('breakfasts:write')) {
      return c.json({ error: 'Accès refusé.' }, 403);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = z.object({
      keys: z.array(z.string().min(1).max(512)).min(1).max(500),
      folderId: z.string().trim().min(1).max(128).nullable(),
    }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'Sélection ou dossier de destination invalide.' }, 400);
    try {
      const result = await moveMediaItemsToFolder(pool, {
        keys: parsed.data.keys,
        folderId: parsed.data.folderId,
        updatedBy: c.get('admin').user_id,
      });
      return c.json(result);
    } catch (error) {
      if (error instanceof MediaFolderError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });

  router.get('/jobs', async c => {
    if (!adminPermissions(c.get('admin').role).includes('breakfasts:write')) {
      return c.json({ error: 'Accès refusé.' }, 403);
    }
    return c.json({ jobs: await listMediaJobs(pool, storage!, libraryItem) });
  });

  router.post('/jobs', async c => {
    if (!adminPermissions(c.get('admin').role).includes('breakfasts:write')) {
      return c.json({ error: 'Accès refusé.' }, 403);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = z.object({
      filename: z.string().trim().min(1).max(240),
      kind: z.enum(['image', 'video', 'pdf', 'audio']).default('video'),
      originalBytes: z.coerce.number().int().min(0).max(600 * 1024 * 1024).optional(),
      folderId: z.string().trim().min(1).max(128).nullable().optional(),
    }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'Paramètres de tâche invalides.' }, 400);
    let targetFolderId: string | null = null;
    try {
      targetFolderId = await assertFolderExists(pool, parsed.data.folderId);
    } catch (error) {
      if (error instanceof MediaFolderError) return c.json({ error: error.message }, error.status);
      throw error;
    }
    const job = await createMediaJob(pool, storage!, {
      id: randomUUID(),
      kind: parsed.data.kind,
      filename: parsed.data.filename,
      status: 'queued',
      stageLabel: 'Envoi vers le serveur…',
      progress: 0,
      originalBytes: parsed.data.originalBytes ?? 0,
      createdBy: c.get('admin').user_id,
    }, libraryItem);
    await rememberMediaJobFolder(pool, job.id, targetFolderId);
    return c.json({ job }, 201);
  });

  router.post('/jobs/:id/fail', async c => {
    if (!adminPermissions(c.get('admin').role).includes('breakfasts:write')) {
      return c.json({ error: 'Accès refusé.' }, 403);
    }
    const body = await c.req.json().catch(() => ({})) as { message?: string };
    const updated = await updateMediaJob(pool, storage!, c.req.param('id'), {
      status: 'failed',
      stageLabel: 'Envoi interrompu',
      errorMessage: typeof body?.message === 'string' && body.message.trim()
        ? body.message.trim().slice(0, 300)
        : 'L’envoi vers le serveur a été interrompu avant sa fin.',
    }, libraryItem);
    return updated ? c.json({ job: updated }) : c.json({ error: 'Tâche introuvable.' }, 404);
  });

  router.get('/jobs/:id', async c => {
    if (!adminPermissions(c.get('admin').role).includes('breakfasts:write')) {
      return c.json({ error: 'Accès refusé.' }, 403);
    }
    const job = await findMediaJob(pool, storage!, c.req.param('id'), libraryItem);
    return job ? c.json({ job }) : c.json({ error: 'Tâche d’import introuvable.' }, 404);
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
    const rawJobId = c.req.query('jobId');
    const jobIdParsed = rawJobId ? z.string().uuid().safeParse(rawJobId) : undefined;
    if (jobIdParsed && !jobIdParsed.success) return c.json({ error: 'Identifiant de tâche invalide.' }, 400);
    const rawFolderId = c.req.query('folderId');
    if (rawFolderId && rawFolderId.length > 128) return c.json({ error: 'Dossier cible invalide.' }, 400);
    try {
      const targetFolderId = await resolveMediaJobFolder(pool, jobIdParsed?.data, rawFolderId);
      await assertFolderExists(pool, targetFolderId);
      const length = c.req.header('Content-Length');
      const declaredSize = length ? Number(length) : undefined;
      if (c.req.query('async') === '1') {
        const result = await importLibraryFileAsync(
          storage!,
          pool,
          filename,
          body,
          requestedKind.data,
          declaredSize,
          c.get('admin').user_id,
          jobIdParsed?.data,
          targetFolderId,
        );
        return c.json(result, 202);
      }
      const imported = await importLibraryStream(storage!, filename, body, requestedKind.data, declaredSize);
      if (targetFolderId) {
        await assignMediaFolder(pool, imported.item.key, targetFolderId, c.get('admin').user_id);
        return c.json({ ...imported, item: { ...imported.item, folderId: targetFolderId } }, 201);
      }
      return c.json(imported, 201);
    } catch (error) {
      if (error instanceof MediaFolderError) return c.json({ error: error.message }, error.status);
      if (error instanceof MediaTooLargeError) return c.json({ error: error.message }, 413);
      if (error instanceof InvalidMediaError) return c.json({ error: error.message }, 400);
      throw error;
    }
  });
  return router;
}
