import { Hono } from 'hono';
import { adminRoutes } from './admin-routes.js';
import { createAdminAuth, type AdminAuth } from './admin-auth.js';
import { networkFailureCode, ServiceUnavailableError } from './service-errors.js';
import { reportDevelopmentError } from './dev-diagnostics.js';
import { cors } from 'hono/cors';
import { bodyLimit } from 'hono/body-limit';
import { breakfastNotificationRoutes, communityNotificationRoutes } from './breakfast-notification-routes.js';
import { secureHeaders } from 'hono/secure-headers';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Database } from './db.js';
import type { Config } from './config.js';
import type { createIdentityVerifier } from './identity.js';
import { getProfile, profileSchema, saveProfile } from './profile.js';
import { getBibleBooks, getBibleChapter, searchBible, getDailyVerse } from './bible.js';
import { generateBreakfastPdfBuffer } from './breakfasts.js';
import { dbRowToBreakfastItem, findFeaturedMobileBreakfast, findNextScheduledPublishAt, isRowVisibleToMobile, listPublishedBreakfasts, queryDbBreakfastById, registerBreakfastPromotionListener } from './breakfasts-repository.js';
import { publishBreakfastToFacebook } from './facebook-repository.js';
import type { ZernioSdkLike } from './zernio.js';
import { isBreakfastMediaType, serveBreakfastMedia } from './breakfast-media.js';
import { mobileCommunityRoutes } from './community-routes.js';
import { mobileEventRoutes } from './event-routes.js';
import { publicSuggestionRoutes } from './suggestion-routes.js';
import { mobileLibraryRoutes } from './library-routes.js';
import { MEDIA_FILE_LIMIT } from './media-library.js';
import { createR2Storage, type R2Storage } from './r2.js';

type Context = { Variables: { userId: string } };
type Services = { config: Config; pool: Database; verifyIdentity: ReturnType<typeof createIdentityVerifier>; adminAuth?: AdminAuth; r2?: R2Storage | null; zernioClient?: ZernioSdkLike | null };

export function createApp({ config, pool, verifyIdentity, adminAuth, r2, zernioClient }: Services) {
  const storage = r2 !== undefined ? r2 : createR2Storage(config);
  if (config.ZERNIO_API_KEY || zernioClient) {
    registerBreakfastPromotionListener(async (rows, sourcePool) => {
      if (sourcePool !== pool) return;
      await Promise.allSettled(
        rows.map(row => publishBreakfastToFacebook({ pool, config, r2: storage, row, zernioClient })),
      );
    });
  }
  const app = new Hono<Context>();
  app.use('*', secureHeaders());
  app.use('/api/*', cors({
    origin: origin => config.origins.includes(origin) ? origin : '', credentials: true,
    allowHeaders: ['Content-Type', 'X-Koinonia-Client', 'Authorization', 'Range'],
    allowMethods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    exposeHeaders: ['Accept-Ranges', 'Content-Range', 'Content-Disposition', 'X-Next-Breakfast-At'],
  }));
  // Les téléversements vidéo admin passent par compression FFmpeg avant R2 (limite 500 Mo) ; les autres routes restent à 3 Mo.
  const defaultLimit = bodyLimit({ maxSize: 3 * 1024 * 1024, onError: c => c.json({ error: 'Le fichier est trop volumineux.' }, 413) });
  const mediaUploadLimit = bodyLimit({ maxSize: MEDIA_FILE_LIMIT + 1024 * 1024, onError: c => c.json({ error: 'La vidéo dépasse la limite autorisée (500 Mo avant compression).' }, 413) });
  const suggestionUploadLimit = bodyLimit({ maxSize: 6 * 1024 * 1024, onError: c => c.json({ error: 'La capture d’écran ou la requête dépasse la limite autorisée (5 Mo max).' }, 413) });
  const voiceUploadLimit = bodyLimit({ maxSize: 11 * 1024 * 1024, onError: c => c.json({ error: 'Le message vocal dépasse la limite autorisée (10 Mo max).' }, 413) });
  app.use('/api/*', async (c, next) => {
    if (c.req.method === 'POST' && c.req.path === '/api/admin/media') return next();
    if (/^\/api\/admin\/(?:breakfasts|library)(?:\/|$)/.test(c.req.path) && c.req.header('Content-Type')?.startsWith('multipart/form-data')) {
      return mediaUploadLimit(c, next);
    }
    if (c.req.method === 'POST' && c.req.path === '/api/suggestions' && c.req.header('Content-Type')?.startsWith('multipart/form-data')) {
      return suggestionUploadLimit(c, next);
    }
    if (c.req.method === 'POST' && /^\/api\/communities\/[^/]+\/voice$/.test(c.req.path) && c.req.header('Content-Type')?.startsWith('multipart/form-data')) {
      return voiceUploadLimit(c, next);
    }
    return defaultLimit(c, next);
  });
  app.get('/health', c => c.json({ status: 'ok' }));

  // Routes publiques Bible (Louis Segond 1910 et New King James Version)
  const parseBibleVersion = (value?: string) => (value?.toLowerCase() === 'nkjv' ? 'nkjv' as const : 'lsg' as const);

  app.get('/api/bible/books', c => {
    return c.json(getBibleBooks(parseBibleVersion(c.req.query('version'))));
  });

  app.get('/api/bible/chapters/:bookId/:chapter', c => {
    const bookId = c.req.param('bookId').toLowerCase();
    const chapter = parseInt(c.req.param('chapter'), 10);
    if (isNaN(chapter)) return c.json({ error: 'Numéro de chapitre invalide.' }, 400);
    const data = getBibleChapter(bookId, chapter, parseBibleVersion(c.req.query('version')));
    if (!data) return c.json({ error: 'Chapitre ou livre introuvable.' }, 404);
    return c.json(data);
  });

  app.get('/api/bible/search', c => {
    const q = c.req.query('q') || '';
    const testament = c.req.query('testament') as 'AT' | 'NT' | undefined;
    const bookId = c.req.query('bookId');
    const limit = c.req.query('limit') ? parseInt(c.req.query('limit')!, 10) : 20;
    const offset = c.req.query('offset') ? parseInt(c.req.query('offset')!, 10) : 0;
    const version = parseBibleVersion(c.req.query('version'));
    return c.json(searchBible(q, { testament, bookId, limit, offset, version }));
  });

  app.get('/api/bible/daily', c => {
    const date = c.req.query('date');
    const version = parseBibleVersion(c.req.query('version'));
    return c.json(getDailyVerse(date, false, version));
  });

  // Les clients mobiles utilisent l'hôte qu'ils ont réellement contacté en développement.
  const breakfastBaseUrl = (requestUrl: string) => config.NODE_ENV === 'development'
    ? new URL(requestUrl).origin : config.API_URL;
  const attachNextSchedule = async (header: (name: string, value: string) => void) => {
    const nextAt = await findNextScheduledPublishAt(pool);
    if (nextAt) header('X-Next-Breakfast-At', nextAt);
  };

  // La visibilité d’une publication peut changer après chaque action éditoriale ou échéance programmée.
  app.use('/api/breakfasts', async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });
  app.use('/api/breakfasts/*', async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });
  app.get('/api/breakfasts', async c => {
    const items = await listPublishedBreakfasts(pool, breakfastBaseUrl(c.req.url));
    await attachNextSchedule(c.header.bind(c));
    return c.json(items);
  });
  app.get('/api/breakfasts/today', async c => {
    const today = await findFeaturedMobileBreakfast(pool, breakfastBaseUrl(c.req.url));
    await attachNextSchedule(c.header.bind(c));
    if (!today) return c.json({ error: 'Aucun Breakfast publié pour le moment.' }, 404);
    return c.json(today);
  });
  const findPublished = async (id: string) => {
    const row = await queryDbBreakfastById(pool, id);
    return row && isRowVisibleToMobile(row) ? row : undefined;
  };
  app.get('/api/breakfasts/:id', async c => {
    const row = await findPublished(c.req.param('id'));
    if (!row) return c.json({ error: 'Breakfast introuvable.' }, 404);
    return c.json(dbRowToBreakfastItem(row, breakfastBaseUrl(c.req.url)));
  });

  app.on(['GET', 'HEAD'], '/api/breakfasts/:id/media/:type', async c => {
    const type = c.req.param('type');
    if (!isBreakfastMediaType(type)) return c.json({ error: 'Média introuvable.' }, 404);
    const row = await findPublished(c.req.param('id'));
    if (!row) return c.json({ error: 'Média introuvable.' }, 404);
    const keyOverride = { video: row.video_key, audio: row.audio_key, pdf: row.pdf_key, thumbnail: row.thumbnail_key, cover: row.cover_key }[type];
    return await serveBreakfastMedia(c.req.raw, config.DATA_DIR, row.id, type, false, {
      r2: storage, keyOverride, videoKey: row.video_key,
    }) ?? c.json({ error: 'Média indisponible pour ce Breakfast.' }, 404);
  });

  app.on(['GET', 'HEAD'], '/api/breakfasts/:id/download/:type', async c => {
    const type = c.req.param('type');
    const row = await findPublished(c.req.param('id'));
    if (!row) return c.json({ error: 'Breakfast introuvable.' }, 404);

    if (type === 'pdf') {
      const original = await serveBreakfastMedia(c.req.raw, config.DATA_DIR, row.id, 'pdf', true, {
        r2: storage, keyOverride: row.pdf_key,
      });
      if (original) return original;
      const item = dbRowToBreakfastItem(row, breakfastBaseUrl(c.req.url));
      if (item.format === 'video' && !item.text.trim()) return c.json({ error: 'PDF indisponible pour ce Breakfast.' }, 404);
      const pdf = generateBreakfastPdfBuffer(item);
      c.header('Content-Type', 'application/pdf');
      c.header('Content-Disposition', `attachment; filename="koinonia-breakfast-${item.id}.pdf"`);
      c.header('Content-Length', String(pdf.length));
      return c.req.method === 'HEAD' ? c.body(null) : c.body(new Uint8Array(pdf));
    }
    if (type !== 'video' && type !== 'audio') {
      return c.json({ error: 'Type de média non supporté. Valeurs acceptées : pdf, audio, video.' }, 400);
    }
    return await serveBreakfastMedia(c.req.raw, config.DATA_DIR, row.id, type, true, {
      r2: storage, keyOverride: type === 'video' ? row.video_key : row.audio_key,
    }) ?? c.json({ error: 'Média indisponible pour ce Breakfast.' }, 404);
  });

  app.route('/api/communities', mobileCommunityRoutes({ config, pool, verifyIdentity, r2: storage }));
  app.route('/api/events', mobileEventRoutes({ pool, r2: storage }));
  app.route('/api/suggestions', publicSuggestionRoutes({ config, pool, r2: storage }));
  app.route('/api/library', mobileLibraryRoutes({ pool, verifyIdentity, r2: storage, dataDir: config.DATA_DIR }));
  app.route('/api/admin', adminRoutes({ config, pool, r2: storage, zernioClient, auth: adminAuth ?? (config.ADMIN_AUTH_SECRET ? createAdminAuth(config) : undefined) }));

  app.use('/api/me/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    const header = c.req.header('Authorization');
    const token = header?.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token) return c.json({ error: 'Votre session a expiré. Reconnectez-vous.' }, 401);
    try { c.set('userId', await verifyIdentity(token)); }
    catch (error) {
      if (error instanceof ServiceUnavailableError) throw error;
      return c.json({ error: 'Votre session a expiré. Reconnectez-vous.' }, 401);
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
      // Les clients web étrangers doivent passer une prérequête CORS avant d'écrire.
      if (c.req.header('X-Koinonia-Client') !== 'mobile') return c.json({ error: 'Requête non autorisée.' }, 403);
      const origin = c.req.header('Origin');
      if (origin && !config.origins.includes(origin)) return c.json({ error: 'Origine non autorisée.' }, 403);
    }
    await next();
  });
  app.get('/api/me/profile', async c => c.json(await getProfile(pool, c.get('userId'), config.API_URL)));
  app.route('/api/me/breakfast-notifications', breakfastNotificationRoutes(pool));
  app.route('/api/me/community-notifications', communityNotificationRoutes(pool));
  app.put('/api/me/profile', async c => {
    if (!c.req.header('Content-Type')?.startsWith('application/json')) return c.json({ error: 'Format de requête invalide.' }, 415);
    const parsed = profileSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Vérifiez les informations du profil.', fields: parsed.error.issues.map(issue => issue.path.join('.')) }, 400);
    await saveProfile(pool, c.get('userId'), parsed.data);
    return c.json(await getProfile(pool, c.get('userId'), config.API_URL));
  });
  app.post('/api/me/avatar', async c => {
    const body = await c.req.parseBody();
    const file = body.photo;
    if (!(file instanceof File) || !file.size || file.size > 2 * 1024 * 1024) return c.json({ error: 'Choisissez une photo de moins de 2 Mo.' }, 400);
    const data = Buffer.from(await file.arrayBuffer());
    const extension = data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff ? 'jpg'
      : data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'png'
      : data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP' ? 'webp' : null;
    if (!extension) return c.json({ error: 'Utilisez une photo JPEG, PNG ou WebP.' }, 400);
    const directory = join(config.DATA_DIR, 'avatars');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const key = `${randomUUID()}.${extension}`;
    const userId = c.get('userId');
    try {
      await writeFile(join(directory, key), data, { mode: 0o600, flag: 'wx' });
      const old = await pool.query('SELECT data->>\'avatarKey\' AS key FROM koinonia_profiles WHERE user_id=$1', [userId]);
      await pool.query(`INSERT INTO koinonia_profiles (user_id, data) VALUES ($1, jsonb_build_object('avatarKey', $2::text))
        ON CONFLICT (user_id) DO UPDATE SET data = koinonia_profiles.data || EXCLUDED.data, updated_at = now()`, [userId, key]);
      if (old.rows[0]?.key && /^[a-f0-9-]+\.(jpg|png|webp)$/.test(old.rows[0].key)) await unlink(join(directory, old.rows[0].key)).catch(() => {});
    } catch (error) { await unlink(join(directory, key)).catch(() => {}); throw error; }
    return c.json(await getProfile(pool, userId, config.API_URL));
  });
  app.get('/api/me/avatar', async c => {
    const result = await pool.query('SELECT data->>\'avatarKey\' AS key FROM koinonia_profiles WHERE user_id=$1', [c.get('userId')]);
    const key: string | undefined = result.rows[0]?.key;
    if (!key || !/^[a-f0-9-]+\.(jpg|png|webp)$/.test(key)) return c.notFound();
    const data = await readFile(join(config.DATA_DIR, 'avatars', key)).catch(() => null);
    if (!data) return c.notFound();
    c.header('Content-Type', key.endsWith('.jpg') ? 'image/jpeg' : key.endsWith('.png') ? 'image/png' : 'image/webp');
    return c.body(new Uint8Array(data));
  });
  app.delete('/api/me/avatar', async c => {
    const result = await pool.query(`WITH previous AS (
      SELECT data->>'avatarKey' AS key FROM koinonia_profiles WHERE user_id=$1 FOR UPDATE
    ), updated AS (
      UPDATE koinonia_profiles SET data = data - 'avatarKey', updated_at = now() WHERE user_id=$1 RETURNING user_id
    ) SELECT previous.key FROM previous, updated`, [c.get('userId')]);
    const key = result.rows[0]?.key;
    if (key && /^[a-f0-9-]+\.(jpg|png|webp)$/.test(key)) await unlink(join(config.DATA_DIR, 'avatars', key)).catch(() => {});
    return c.json({ removed: Boolean(result.rowCount) });
  });
  app.onError(async (error, c) => {
    const code = 'code' in error && typeof error.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(error.code) ? error.code : 'INTERNAL_ERROR';
    console.error('Une requête de l’API a échoué.', {
      method: c.req.method, path: c.req.path, code, networkCode: networkFailureCode(error),
    });
    if (config.NODE_ENV === 'development') await reportDevelopmentError(error);
    if (!(error instanceof ServiceUnavailableError) && networkFailureCode(error)) {
      const unavailable = new ServiceUnavailableError('DATABASE_UNAVAILABLE', error);
      return c.json({ error: unavailable.message, message: unavailable.message, code: unavailable.code }, 503);
    }
    if (error instanceof ServiceUnavailableError) {
      return c.json({ error: error.message, message: error.message, code: error.code }, 503);
    }
    return c.json({ error: 'Le service est temporairement indisponible. Réessayez.' }, 500);
  });
  return app;
}
