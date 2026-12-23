import { Hono, type Context as HonoContext } from 'hono';
import { z } from 'zod';
import type { Config } from './config.js';
import type { Database } from './db.js';
import { adminPermissions, type Admin } from './admin.js';
import {
  deleteBreakfast,
  dbRowToAdminRecord,
  insertBreakfast,
  isValidCalendarDate,
  listAdminBreakfasts,
  promoteDueScheduledBreakfasts,
  queryDbBreakfastById,
  scheduledPublishMs,
  toIsoDate,
  updateBreakfast,
  type BreakfastStatus,
  type DbBreakfastRow,
  type MediaKeysPatch,
} from './breakfasts-repository.js';
import { resolveBibleVerseReference } from './bible-reference.js';
import { createR2Storage, R2_FREE_QUOTA_BYTES, type R2Storage } from './r2.js';
import {
  attachJobToBreakfast,
  detachJobsForBreakfast,
  findMediaJob,
  isActiveMediaJobStatus,
  listPendingJobsForBreakfasts,
  type MediaJobRecord,
} from './media-jobs.js';
import { importLibraryFile, InvalidMediaError, libraryItem, resolveMediaReferences, type MediaReferences } from './media-library.js';
import { isBreakfastMediaType, serveBreakfastMedia } from './breakfast-media.js';
import { notifyBreakfastScheduleChanged } from './cron.js';
import {
  getFacebookPublicationsForBreakfastIds,
  publishBreakfastToFacebook,
  type FacebookPublicationRecord,
  type PublishBreakfastFacebookSummary,
} from './facebook-repository.js';
import type { ZernioSdkLike } from './zernio.js';

type Context = { Variables: { admin: Admin } };

const formatValues = ['video', 'text', 'both'] as const;
const statusValues = ['published', 'scheduled', 'draft', 'archived'] as const;

const mediaReference = z.string().min(1).max(1024).nullable().optional();
const publishedOnSchema = z
  .string()
  .refine(isValidCalendarDate, 'La date de publication est invalide.')
  .nullable()
  .optional();
const createSchema = z.object({
  id: z.string().trim().min(2).max(80).optional(),
  title: z.string().trim().min(3, 'Le titre doit contenir au moins 3 caractères.').max(160),
  summary: z.string().trim().max(1000).optional(),
  text: z.string().max(40000).optional(),
  prayer: z.string().trim().max(4000).optional(),
  author: z.string().trim().max(120).optional(),
  scriptureRef: z.string().trim().max(160).optional(),
  scriptureText: z.string().trim().max(2000).optional(),
  dailyVerseRef: z.string().trim().max(120).optional(),
  dailyVerseRefEn: z.string().trim().max(120).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(12).optional(),
  format: z.enum(formatValues).default('both'),
  status: z.enum(statusValues).default('draft'),
  publishedOn: publishedOnSchema,
  publishTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'L’heure de publication est invalide.').optional(),
  media: z.object({ video: mediaReference, cover: mediaReference, pdf: mediaReference }).strict().optional(),
  videoJobId: z.string().uuid().nullable().optional(),
  durationSeconds: z.coerce.number().int().min(0).max(18000).optional(),
});

const updateSchema = createSchema.partial().extend({
  format: z.enum(formatValues).optional(),
  status: z.enum(statusValues).optional(),
});

function validateDailyVerseInput(
  raw?: string,
  version: 'lsg' | 'nkjv' = 'lsg',
): { error?: string; normalized?: string } {
  if (raw === undefined) return {};
  const trimmed = raw.trim();
  if (!trimmed) return { normalized: '' };
  const resolved = resolveBibleVerseReference(trimmed, version);
  if (!resolved) {
    return {
      error: version === 'nkjv'
        ? 'Référence anglaise NKJV introuvable dans la Bible (ex. 2 Cor 5:17 ou John 3:16).'
        : 'Référence de « Verset du jour » introuvable dans la Bible (ex. 2 Cor 5:17 ou Jean 3:16).',
    };
  }
  return { normalized: `${resolved.bookName} ${resolved.chapter}:${resolved.number}` };
}

function validateStatusAndPermissions(
  admin: Admin,
  targetStatus: BreakfastStatus,
  publishedOn?: string | null,
  publishTime?: string,
): { status: number; message: string } | null {
  const perms = adminPermissions(admin.role);
  if (!perms.includes('breakfasts:write')) {
    return { status: 403, message: 'Vous n’avez pas la permission de modifier les Breakfasts.' };
  }
  if (targetStatus === 'scheduled') {
    if (!perms.includes('breakfasts:schedule')) {
      return { status: 403, message: 'Vous n’avez pas la permission de programmer un Breakfast.' };
    }
    if (!publishedOn) {
      return { status: 400, message: 'Choisissez une date de publication pour programmer ce Breakfast.' };
    }
    const ms = scheduledPublishMs(publishedOn, publishTime ?? '06:00');
    if (ms === undefined) {
      return { status: 400, message: 'La date ou l’heure de publication est invalide.' };
    }
    if (ms <= Date.now()) {
      return { status: 400, message: 'La date et l’heure de programmation doivent être dans le futur.' };
    }
  }
  if ((targetStatus === 'published' || targetStatus === 'archived') && !perms.includes('breakfasts:publish')) {
    return { status: 403, message: 'Seuls les administrateurs peuvent publier ou archiver un Breakfast.' };
  }
  return null;
}

async function parseBreakfastPayload(c: { req: { header: (k: string) => string | undefined; json: () => Promise<unknown>; parseBody: () => Promise<Record<string, unknown>> } }) {
  const ct = c.req.header('Content-Type') ?? '';
  if (ct.includes('multipart/form-data')) {
    const body = await c.req.parseBody().catch(() => ({} as Record<string, unknown>));
    const str = (k: string) => (typeof body[k] === 'string' ? (body[k] as string) : undefined);
    const file = (k: string) => (body[k] instanceof File ? (body[k] as File) : undefined);
    let tags: string[] | undefined;
    const rawTags = str('tags');
    if (rawTags !== undefined) {
      try {
        const parsed = JSON.parse(rawTags);
        tags = Array.isArray(parsed) ? parsed.map(String) : undefined;
      } catch {
        tags = rawTags.split(',').map(t => t.trim()).filter(Boolean);
      }
    }
    const payload = {
      ...(str('id') !== undefined ? { id: str('id') } : {}),
      ...(str('title') !== undefined ? { title: str('title') } : {}),
      ...(str('summary') !== undefined ? { summary: str('summary') } : {}),
      ...(str('text') !== undefined ? { text: str('text') } : {}),
      ...(str('prayer') !== undefined ? { prayer: str('prayer') } : {}),
      ...(str('author') !== undefined ? { author: str('author') } : {}),
      ...(str('scriptureRef') !== undefined ? { scriptureRef: str('scriptureRef') } : {}),
      ...(str('scriptureText') !== undefined ? { scriptureText: str('scriptureText') } : {}),
      ...(str('dailyVerseRef') !== undefined ? { dailyVerseRef: str('dailyVerseRef') } : {}),
      ...(str('dailyVerseRefEn') !== undefined ? { dailyVerseRefEn: str('dailyVerseRefEn') } : {}),
      ...(tags !== undefined ? { tags } : {}),
      ...(str('format') !== undefined ? { format: str('format') } : {}),
      ...(str('status') !== undefined ? { status: str('status') } : {}),
      ...(str('publishedOn') !== undefined ? { publishedOn: str('publishedOn') || null } : {}),
      ...(str('publishTime') !== undefined ? { publishTime: str('publishTime') } : {}),
      ...(str('videoJobId') !== undefined ? { videoJobId: str('videoJobId') || null } : {}),
      ...(str('durationSeconds') !== undefined ? { durationSeconds: str('durationSeconds') } : {}),
    };
    return {
      payload,
      files: {
        video: file('video'),
        pdf: file('pdf'),
        cover: file('cover'),
      },
    };
  }

  const json = await c.req.json().catch(() => null);
  return { payload: json, files: {} };
}

type Files = { video?: File; pdf?: File; cover?: File };

async function prepareMedia(storage: R2Storage | null, media: MediaReferences | undefined, files: Files) {
  const references = { ...media };
  const uploads = ['video', 'pdf', 'cover'] as const;
  if (!Object.keys(references).length && !uploads.some(field => files[field])) return { patch: {} as MediaKeysPatch };
  if (!storage) throw new InvalidMediaError('Configurez le stockage média avant d’associer un média.');
  let compression;
  for (const field of uploads) {
    const file = files[field];
    if (!file) continue;
    const expectedKind = field === 'cover' ? 'image' : field;
    const imported = await importLibraryFile(storage, file, expectedKind);
    references[field] = imported.item.key;
    if ('compression' in imported && imported.compression) compression = imported.compression;
  }
  return { patch: await resolveMediaReferences(storage, references), compression };
}

function publicationError(
  input: z.infer<typeof updateSchema>,
  patch: MediaKeysPatch,
  current?: DbBreakfastRow,
  pendingVideoJob?: MediaJobRecord,
) {
  const format = input.format ?? current?.format ?? 'both';
  const status = input.status ?? current?.status ?? 'draft';
  const video = patch.videoKey === undefined ? current?.video_key : patch.videoKey;
  if (status === 'published' && format !== 'text' && !video && pendingVideoJob) {
    return 'La vidéo est encore en cours de traitement. Enregistrez en brouillon ou programmez ce Breakfast pour le publier automatiquement dès qu’elle sera prête.';
  }
  if (status !== 'draft' && status !== 'archived' && format !== 'text' && !video && !pendingVideoJob) {
    return 'Associez une vidéo avant de publier ou de programmer ce Breakfast.';
  }
  return null;
}

export function adminBreakfastRoutes({ config, pool, r2, zernioClient }: { config: Config; pool: Database; r2?: R2Storage | null; zernioClient?: ZernioSdkLike | null }) {
  const storage = r2 !== undefined ? r2 : createR2Storage(config);
  const router = new Hono<Context>();
  const resolveVideoJobSelection = async (
    media: MediaReferences | undefined,
    videoJobId: string | null | undefined,
  ): Promise<{ media: MediaReferences | undefined; pendingJob?: MediaJobRecord }> => {
    if (!videoJobId) return { media };
    const job = await findMediaJob(pool, storage, videoJobId, libraryItem);
    if (!job || job.kind !== 'video') {
      throw new InvalidMediaError('La tâche vidéo sélectionnée est introuvable.');
    }
    if (job.status === 'failed') {
      throw new InvalidMediaError(job.errorMessage || 'Le traitement de la vidéo sélectionnée a échoué.');
    }
    if (job.status === 'completed' && job.mediaKey) {
      return { media: { ...media, video: job.mediaKey } };
    }
    if (isActiveMediaJobStatus(job.status)) {
      return { media, pendingJob: job };
    }
    return { media };
  };
  const record = async (
    row: DbBreakfastRow,
    preloadedFacebook?: FacebookPublicationRecord[],
    preloadedJob?: MediaJobRecord,
  ) => {
    const base = dbRowToAdminRecord(row, config.API_URL, storage);
    const pubs = preloadedFacebook ?? (await getFacebookPublicationsForBreakfastIds(pool, [row.id])).get(row.id);
    if (pubs?.length) base.facebookPublications = pubs;
    const job = preloadedJob ?? (await listPendingJobsForBreakfasts(pool, storage, [row.id], libraryItem)).get(row.id);
    if (job) {
      base.pendingVideoJob = {
        id: job.id,
        status: job.status,
        stageLabel: job.stageLabel,
        progress: job.progress,
        ...(job.errorMessage ? { errorMessage: job.errorMessage } : {}),
      };
    }
    return base;
  };
  const getRow = (id: string) => queryDbBreakfastById(pool, id);
  const canEdit = (admin: Admin, row: DbBreakfastRow) => {
    const permissions = adminPermissions(admin.role);
    return permissions.includes('breakfasts:write') &&
      (!['published', 'archived'].includes(row.status) || permissions.includes('breakfasts:publish'));
  };

  router.use('*', async (c, next) => {
    if (!adminPermissions(c.get('admin').role).includes('breakfasts:write')) {
      return c.json({ error: 'Accès aux Breakfasts refusé.' }, 403);
    }
    await next();
  });

  router.get('/storage', async c => {
    if (storage) {
      const stats = await storage.getUsageStats();
      return c.json({
        configured: stats.configured,
        totalBytes: stats.totalBytes,
        objectCount: stats.objectCount,
        quotaBytes: stats.quotaBytes,
      });
    }
    return c.json({ configured: false, totalBytes: 0, objectCount: 0, quotaBytes: R2_FREE_QUOTA_BYTES });
  });

  router.get('/', async c => {
    const items = await listAdminBreakfasts(pool, config.API_URL, storage);
    const ids = items.map(i => i.id);
    const [pubMap, pendingJobs] = await Promise.all([
      getFacebookPublicationsForBreakfastIds(pool, ids),
      listPendingJobsForBreakfasts(pool, storage, ids, libraryItem),
    ]);
    return c.json(items.map(item => {
      const pubs = pubMap.get(item.id);
      const job = pendingJobs.get(item.id);
      return {
        ...item,
        ...(pubs?.length ? { facebookPublications: pubs } : {}),
        ...(job ? {
          pendingVideoJob: {
            id: job.id,
            status: job.status,
            stageLabel: job.stageLabel,
            progress: job.progress,
            ...(job.errorMessage ? { errorMessage: job.errorMessage } : {}),
          },
        } : {}),
      };
    }));
  });

  router.get('/:id', async c => {
    const row = await getRow(c.req.param('id'));
    return row ? c.json(await record(row)) : c.json({ error: 'Breakfast introuvable.' }, 404);
  });

  router.on(['GET', 'HEAD'], '/:id/media/:type', async c => {
    const type = c.req.param('type');
    if (!isBreakfastMediaType(type)) return c.json({ error: 'Média introuvable.' }, 404);
    const row = await getRow(c.req.param('id'));
    if (!row) return c.json({ error: 'Breakfast introuvable.' }, 404);
    const key = { video: row.video_key, audio: row.audio_key, pdf: row.pdf_key, thumbnail: row.thumbnail_key, cover: row.cover_key }[type];
    const response = await serveBreakfastMedia(c.req.raw, config.DATA_DIR, row.id, type, false, {
      r2: storage, keyOverride: key, videoKey: row.video_key, private: true,
    });
    return response ?? c.json({ error: 'Média indisponible.' }, 404);
  });

  router.post('/', async c => {
    const admin = c.get('admin');
    const { payload, files } = await parseBreakfastPayload(c);
    const parsed = createSchema.safeParse(payload);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message }, 400);
    const input = parsed.data;
    const permission = validateStatusAndPermissions(admin, input.status, input.publishedOn, input.publishTime);
    if (permission) return c.json({ error: permission.message }, permission.status as 400 | 403);
    const verseCheck = validateDailyVerseInput(input.dailyVerseRef, 'lsg');
    if (verseCheck.error) return c.json({ error: verseCheck.error }, 400);
    if (verseCheck.normalized !== undefined) input.dailyVerseRef = verseCheck.normalized;
    const verseEnCheck = validateDailyVerseInput(input.dailyVerseRefEn, 'nkjv');
    if (verseEnCheck.error) return c.json({ error: verseEnCheck.error }, 400);
    if (verseEnCheck.normalized !== undefined) input.dailyVerseRefEn = verseEnCheck.normalized;
    try {
      const { media: resolvedMedia, pendingJob } = await resolveVideoJobSelection(input.media, input.videoJobId);
      const { patch, compression } = await prepareMedia(storage, resolvedMedia, files);
      const issue = publicationError(input, patch, undefined, pendingJob);
      if (issue) return c.json({ error: issue }, 400);
      const row = await insertBreakfast(pool, input, admin.user_id, patch);
      if (pendingJob) {
        await attachJobToBreakfast(pool, storage, pendingJob.id, row.id);
      }
      notifyBreakfastScheduleChanged();
      let facebookSummary: PublishBreakfastFacebookSummary | undefined;
      if (row.status === 'published') {
        facebookSummary = await publishBreakfastToFacebook({
          pool,
          config,
          r2: storage,
          row,
          zernioClient,
          adminUserId: admin.user_id,
        });
      }
      return c.json({
        item: await record(row, facebookSummary?.publications, pendingJob),
        compression,
        ...(facebookSummary ? { facebookSummary } : {}),
      }, 201);
    } catch (error) {
      if (error instanceof InvalidMediaError) return c.json({ error: error.message }, 400);
      throw error;
    }
  });

  const handleUpdate = async (c: HonoContext<Context>) => {
    const admin = c.get('admin');
    await promoteDueScheduledBreakfasts(pool);
    const current = await getRow(c.req.param('id')!);
    if (!current) return c.json({ error: 'Breakfast introuvable.' }, 404);
    if (!canEdit(admin, current)) return c.json({ error: 'Permission insuffisante.' }, 403);
    const { payload, files } = await parseBreakfastPayload(c);
    const parsed = updateSchema.safeParse(c.req.path.endsWith('/media') ? {} : payload);
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message }, 400);
    const input = parsed.data;
    const verseCheck = validateDailyVerseInput(input.dailyVerseRef, 'lsg');
    if (verseCheck.error) return c.json({ error: verseCheck.error }, 400);
    if (verseCheck.normalized !== undefined) input.dailyVerseRef = verseCheck.normalized;
    const verseEnCheck = validateDailyVerseInput(input.dailyVerseRefEn, 'nkjv');
    if (verseEnCheck.error) return c.json({ error: verseEnCheck.error }, 400);
    if (verseEnCheck.normalized !== undefined) input.dailyVerseRefEn = verseEnCheck.normalized;
    const targetStatus = input.status ?? current.status;
    const targetPublishedOn = input.publishedOn !== undefined ? input.publishedOn : toIsoDate(current.published_on) ?? null;
    const targetPublishTime = input.publishTime ?? current.publish_time;
    if (input.status !== undefined || input.publishedOn !== undefined || input.publishTime !== undefined || targetStatus === 'scheduled') {
      const permission = validateStatusAndPermissions(admin, targetStatus, targetPublishedOn, targetPublishTime);
      if (permission) return c.json({ error: permission.message }, permission.status as 400 | 403);
    }
    try {
      const { media: resolvedMedia, pendingJob } = await resolveVideoJobSelection(input.media, input.videoJobId);
      const { patch, compression } = await prepareMedia(storage, resolvedMedia, files);
      const existingPendingJob = pendingJob ?? (input.videoJobId === null || patch.videoKey !== undefined
        ? undefined
        : (await listPendingJobsForBreakfasts(pool, storage, [current.id], libraryItem)).get(current.id));
      const issue = publicationError(input, patch, current, existingPendingJob);
      if (issue) return c.json({ error: issue }, 400);
      const row = await updateBreakfast(pool, current, input, admin.user_id, patch);
      if (!row) return c.json({ error: 'Le Breakfast a changé. Rechargez la page avant de réessayer.' }, 409);
      if (pendingJob) {
        await attachJobToBreakfast(pool, storage, pendingJob.id, row.id);
      } else if (input.videoJobId === null || patch.videoKey !== undefined) {
        await detachJobsForBreakfast(pool, storage, row.id);
      }
      notifyBreakfastScheduleChanged();
      let facebookSummary: PublishBreakfastFacebookSummary | undefined;
      if (row.status === 'published') {
        facebookSummary = await publishBreakfastToFacebook({
          pool,
          config,
          r2: storage,
          row,
          zernioClient,
          adminUserId: admin.user_id,
          force: false,
        });
      }
      return c.json({
        item: await record(row, facebookSummary?.publications, existingPendingJob),
        compression,
        ...(facebookSummary ? { facebookSummary } : {}),
      });
    } catch (error) {
      if (error instanceof InvalidMediaError) return c.json({ error: error.message }, 400);
      throw error;
    }
  };

  router.put('/:id', handleUpdate);
  router.patch('/:id', handleUpdate);
  router.post('/:id/media', handleUpdate);

  router.delete('/:id', async c => {
    const row = await getRow(c.req.param('id'));
    if (!row) return c.json({ error: 'Breakfast introuvable.' }, 404);
    if (!canEdit(c.get('admin'), row)) return c.json({ error: 'Permission insuffisante.' }, 403);
    const deleted = await deleteBreakfast(pool, row);
    if (deleted) {
      notifyBreakfastScheduleChanged();
      return c.json({ deleted: true, id: row.id });
    }
    return c.json({ error: 'Le Breakfast a changé. Rechargez la page avant de réessayer.' }, 409);
  });

  return router;
}
