import { randomUUID } from 'node:crypto';
import type { Config } from './config.js';
import type { Database } from './db.js';
import type { DbBreakfastRow } from './breakfasts-repository.js';
import type { R2Storage } from './r2.js';
import {
  buildBreakfastFacebookReadingContent,
  buildBreakfastFacebookVideoContent,
  createFacebookPost,
  createZernioClient,
  deleteZernioPost,
  discoverFacebookAccountsAndPages,
  getZernioPostSnapshot,
  resolveBreakfastMediaDirectUrl,
  ZernioIntegrationError,
  type ZernioSdkLike,
} from './zernio.js';

export type FacebookFormatKind = 'video' | 'reading' | 'manual';
export type FacebookPublicationStatus = 'published' | 'scheduled' | 'failed' | 'pending' | 'cancelled';

export class FacebookPublicationError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'FacebookPublicationError';
    this.statusCode = statusCode;
  }
}

export type FacebookSettingsRecord = {
  accountId: string | null;
  pageId: string | null;
  pageName: string | null;
  updatedBy: string | null;
  updatedAt: string | null;
};

export type FacebookPublicationRecord = {
  id: string;
  breakfastId: string | null;
  breakfastTitle?: string | null;
  formatKind: FacebookFormatKind;
  zernioPostId: string | null;
  accountId: string | null;
  pageId: string | null;
  platformPostId: string | null;
  platformPostUrl: string | null;
  content: string;
  mediaType: 'none' | 'image' | 'video';
  status: FacebookPublicationStatus;
  errorMessage: string | null;
  scheduledFor: string | null;
  publishedAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
};

export type PublishBreakfastFacebookSummary = {
  attempted: boolean;
  skippedReason?: 'not_configured' | 'no_account' | 'already_published';
  message?: string;
  publications: FacebookPublicationRecord[];
};

function toIsoString(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function mapPublicationRow(row: Record<string, unknown>): FacebookPublicationRecord {
  return {
    id: String(row.id),
    breakfastId: row.breakfast_id ? String(row.breakfast_id) : null,
    ...(row.breakfast_title !== undefined ? { breakfastTitle: row.breakfast_title ? String(row.breakfast_title) : null } : {}),
    formatKind: row.format_kind as FacebookFormatKind,
    zernioPostId: row.zernio_post_id ? String(row.zernio_post_id) : null,
    accountId: row.account_id ? String(row.account_id) : null,
    pageId: row.page_id ? String(row.page_id) : null,
    platformPostId: row.platform_post_id ? String(row.platform_post_id) : null,
    platformPostUrl: row.platform_post_url ? String(row.platform_post_url) : null,
    content: String(row.content ?? ''),
    mediaType: (row.media_type as 'none' | 'image' | 'video') ?? 'none',
    status: row.status as FacebookPublicationStatus,
    errorMessage: row.error_message ? String(row.error_message) : null,
    scheduledFor: toIsoString(row.scheduled_for),
    publishedAt: toIsoString(row.published_at),
    createdBy: row.created_by ? String(row.created_by) : null,
    createdAt: toIsoString(row.created_at) ?? new Date().toISOString(),
    updatedAt: toIsoString(row.updated_at) ?? new Date().toISOString(),
  };
}

export async function getFacebookSettings(pool: Database): Promise<FacebookSettingsRecord> {
  try {
    const res = await pool.query(
      'SELECT account_id, page_id, page_name, updated_by, updated_at FROM koinonia_facebook_settings WHERE id = $1',
      ['default'],
      { retryRead: true },
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    if (!row) {
      return { accountId: null, pageId: null, pageName: null, updatedBy: null, updatedAt: null };
    }
    return {
      accountId: row.account_id ? String(row.account_id) : null,
      pageId: row.page_id ? String(row.page_id) : null,
      pageName: row.page_name ? String(row.page_name) : null,
      updatedBy: row.updated_by ? String(row.updated_by) : null,
      updatedAt: toIsoString(row.updated_at),
    };
  } catch (error) {
    if ((error as { code?: string }).code === '42P01') {
      return { accountId: null, pageId: null, pageName: null, updatedBy: null, updatedAt: null };
    }
    throw error;
  }
}

export async function saveFacebookSettings(
  pool: Database,
  input: { accountId: string; pageId: string; pageName: string; adminUserId: string },
): Promise<FacebookSettingsRecord> {
  const res = await pool.query(
    `INSERT INTO koinonia_facebook_settings (id, account_id, page_id, page_name, updated_by, updated_at)
     VALUES ('default', $1, $2, $3, $4, now())
     ON CONFLICT (id) DO UPDATE SET
       account_id = EXCLUDED.account_id,
       page_id = EXCLUDED.page_id,
       page_name = EXCLUDED.page_name,
       updated_by = EXCLUDED.updated_by,
       updated_at = now()
     RETURNING account_id, page_id, page_name, updated_by, updated_at`,
    [input.accountId, input.pageId, input.pageName, input.adminUserId],
  );
  const row = res.rows[0] as Record<string, unknown>;
  return {
    accountId: row.account_id ? String(row.account_id) : null,
    pageId: row.page_id ? String(row.page_id) : null,
    pageName: row.page_name ? String(row.page_name) : null,
    updatedBy: row.updated_by ? String(row.updated_by) : null,
    updatedAt: toIsoString(row.updated_at),
  };
}

export async function upsertBreakfastFacebookPublication(
  pool: Database,
  input: {
    breakfastId: string;
    formatKind: 'video' | 'reading';
    zernioPostId?: string | null;
    accountId?: string | null;
    pageId?: string | null;
    platformPostId?: string | null;
    platformPostUrl?: string | null;
    content: string;
    mediaType: 'none' | 'image' | 'video';
    status: FacebookPublicationStatus;
    errorMessage?: string | null;
    scheduledFor?: string | null;
    publishedAt?: string | null;
    createdBy?: string | null;
  },
): Promise<FacebookPublicationRecord> {
  const id = randomUUID();
  const res = await pool.query(
    `INSERT INTO koinonia_facebook_publications (
       id, breakfast_id, format_kind, zernio_post_id, account_id, page_id,
       platform_post_id, platform_post_url, content, media_type, status,
       error_message, scheduled_for, published_at, created_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
     ON CONFLICT (breakfast_id, format_kind) WHERE breakfast_id IS NOT NULL
     DO UPDATE SET
       zernio_post_id = COALESCE(EXCLUDED.zernio_post_id, koinonia_facebook_publications.zernio_post_id),
       account_id = COALESCE(EXCLUDED.account_id, koinonia_facebook_publications.account_id),
       page_id = COALESCE(EXCLUDED.page_id, koinonia_facebook_publications.page_id),
       platform_post_id = COALESCE(EXCLUDED.platform_post_id, koinonia_facebook_publications.platform_post_id),
       platform_post_url = COALESCE(EXCLUDED.platform_post_url, koinonia_facebook_publications.platform_post_url),
       content = EXCLUDED.content,
       media_type = EXCLUDED.media_type,
       status = EXCLUDED.status,
       error_message = EXCLUDED.error_message,
       scheduled_for = EXCLUDED.scheduled_for,
       published_at = COALESCE(EXCLUDED.published_at, koinonia_facebook_publications.published_at),
       updated_at = now()
     RETURNING *`,
    [
      id,
      input.breakfastId,
      input.formatKind,
      input.zernioPostId ?? null,
      input.accountId ?? null,
      input.pageId ?? null,
      input.platformPostId ?? null,
      input.platformPostUrl ?? null,
      input.content,
      input.mediaType,
      input.status,
      input.errorMessage ?? null,
      input.scheduledFor ?? null,
      input.publishedAt ?? null,
      input.createdBy ?? null,
    ],
  );
  return mapPublicationRow(res.rows[0] as Record<string, unknown>);
}

export async function insertManualFacebookPublication(
  pool: Database,
  input: {
    breakfastId?: string | null;
    formatKind?: FacebookFormatKind;
    zernioPostId?: string | null;
    accountId?: string | null;
    pageId?: string | null;
    platformPostId?: string | null;
    platformPostUrl?: string | null;
    content: string;
    mediaType: 'none' | 'image' | 'video';
    status: FacebookPublicationStatus;
    errorMessage?: string | null;
    scheduledFor?: string | null;
    publishedAt?: string | null;
    createdBy?: string | null;
  },
): Promise<FacebookPublicationRecord> {
  const id = randomUUID();
  const res = await pool.query(
    `INSERT INTO koinonia_facebook_publications (
       id, breakfast_id, format_kind, zernio_post_id, account_id, page_id,
       platform_post_id, platform_post_url, content, media_type, status,
       error_message, scheduled_for, published_at, created_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
     RETURNING *`,
    [
      id,
      input.breakfastId ?? null,
      input.formatKind ?? 'manual',
      input.zernioPostId ?? null,
      input.accountId ?? null,
      input.pageId ?? null,
      input.platformPostId ?? null,
      input.platformPostUrl ?? null,
      input.content,
      input.mediaType,
      input.status,
      input.errorMessage ?? null,
      input.scheduledFor ?? null,
      input.publishedAt ?? null,
      input.createdBy ?? null,
    ],
  );
  return mapPublicationRow(res.rows[0] as Record<string, unknown>);
}

async function syncPublicationStatusFromZernio(
  pool: Database,
  client: ZernioSdkLike,
  item: FacebookPublicationRecord,
  fallbackStatus?: 'published',
): Promise<FacebookPublicationRecord> {
  if (!item.zernioPostId) return item;
  const snapshot = await getZernioPostSnapshot(client, item.zernioPostId);
  const nextStatus = snapshot?.status ?? fallbackStatus;
  if (!nextStatus || (nextStatus !== 'published' && nextStatus !== 'failed')) {
    return item;
  }
  const publishedAt =
    nextStatus === 'published'
      ? (snapshot?.publishedAt ?? item.publishedAt ?? new Date().toISOString())
      : item.publishedAt;
  const platformPostId = snapshot?.platformPostId ?? item.platformPostId;
  const platformPostUrl = snapshot?.platformPostUrl ?? item.platformPostUrl;
  const errorMessage = nextStatus === 'failed' ? (snapshot?.errorMessage ?? item.errorMessage) : null;

  await pool.query(
    `UPDATE koinonia_facebook_publications
     SET status = $2,
         platform_post_id = COALESCE($3, platform_post_id),
         platform_post_url = COALESCE($4, platform_post_url),
         published_at = COALESCE($5, published_at),
         error_message = $6,
         updated_at = now()
     WHERE id = $1`,
    [item.id, nextStatus, platformPostId, platformPostUrl, publishedAt, errorMessage],
  );

  return {
    ...item,
    status: nextStatus,
    platformPostId,
    platformPostUrl,
    publishedAt,
    errorMessage,
  };
}

export async function listFacebookPublications(
  pool: Database,
  limit = 50,
  client?: ZernioSdkLike | null,
): Promise<FacebookPublicationRecord[]> {
  try {
    const res = await pool.query(
      `SELECT p.*, b.title AS breakfast_title
       FROM koinonia_facebook_publications p
       LEFT JOIN koinonia_breakfasts b ON b.id = p.breakfast_id
       ORDER BY p.created_at DESC
       LIMIT $1`,
      [Math.min(Math.max(limit, 1), 100)],
      { retryRead: true },
    );
    const items = (res.rows ?? []).map(row => mapPublicationRow(row as Record<string, unknown>));
    if (!client?.posts?.getPost) {
      return items;
    }

    const nowMs = Date.now();
    const candidates = items
      .filter((item) => {
        if ((item.status !== 'scheduled' && item.status !== 'pending') || !item.zernioPostId) {
          return false;
        }
        if (!item.scheduledFor) return true;
        const scheduledMs = Date.parse(item.scheduledFor);
        return Number.isNaN(scheduledMs) || scheduledMs <= nowMs;
      })
      .slice(0, 10);

    if (!candidates.length) {
      return items;
    }

    const syncedById = new Map<string, FacebookPublicationRecord>();
    await Promise.all(
      candidates.map(async (item) => {
        try {
          const updated = await syncPublicationStatusFromZernio(pool, client, item);
          syncedById.set(item.id, updated);
        } catch {
          // Ne jamais bloquer l'affichage de l'historique si la synchronisation distante échoue.
        }
      }),
    );

    return items.map((item) => syncedById.get(item.id) ?? item);
  } catch (error) {
    if ((error as { code?: string }).code === '42P01') return [];
    throw error;
  }
}

export async function cancelFacebookPublication(
  pool: Database,
  client: ZernioSdkLike | null,
  publicationId: string,
): Promise<FacebookPublicationRecord> {
  const existingRes = await pool.query(
    `SELECT p.*, b.title AS breakfast_title
     FROM koinonia_facebook_publications p
     LEFT JOIN koinonia_breakfasts b ON b.id = p.breakfast_id
     WHERE p.id = $1
     LIMIT 1`,
    [publicationId],
    { retryRead: true },
  );

  const row = existingRes.rows[0] as Record<string, unknown> | undefined;
  if (!row) {
    throw new FacebookPublicationError('Diffusion introuvable.', 404);
  }

  const currentStatus = String(row.status) as FacebookPublicationStatus;
  if (currentStatus === 'published') {
    throw new FacebookPublicationError(
      'Cette diffusion a déjà été publiée sur Facebook et ne peut pas être désactivée.',
      409,
    );
  }

  if (currentStatus === 'cancelled') {
    return mapPublicationRow(row);
  }

  const zernioPostId = typeof row.zernio_post_id === 'string' ? row.zernio_post_id.trim() : '';
  if (zernioPostId) {
    if (!client) {
      throw new FacebookPublicationError(
        'Le service de diffusion Facebook n’est pas encore configuré sur le serveur.',
        400,
      );
    }
    try {
      await deleteZernioPost(client, zernioPostId);
    } catch (error) {
      if (error instanceof ZernioIntegrationError && error.code === 'ALREADY_PUBLISHED') {
        await syncPublicationStatusFromZernio(pool, client, mapPublicationRow(row), 'published');
        throw new FacebookPublicationError(
          'Cette diffusion a déjà été publiée sur Facebook et ne peut pas être désactivée.',
          409,
        );
      }
      throw error;
    }
  }

  const updatedRes = await pool.query(
    `UPDATE koinonia_facebook_publications
     SET status = 'cancelled',
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [publicationId],
  );
  const updatedRow = updatedRes.rows[0] as Record<string, unknown>;
  if (row.breakfast_title !== undefined) {
    updatedRow.breakfast_title = row.breakfast_title;
  }
  return mapPublicationRow(updatedRow);
}

export async function deleteFacebookPublication(
  pool: Database,
  client: ZernioSdkLike | null,
  publicationId: string,
): Promise<void> {
  const existingRes = await pool.query(
    `SELECT id, status, zernio_post_id
     FROM koinonia_facebook_publications
     WHERE id = $1
     LIMIT 1`,
    [publicationId],
    { retryRead: true },
  );

  const row = existingRes.rows[0] as Record<string, unknown> | undefined;
  if (!row) {
    throw new FacebookPublicationError('Diffusion introuvable.', 404);
  }

  const currentStatus = String(row.status) as FacebookPublicationStatus;
  if (currentStatus === 'published') {
    throw new FacebookPublicationError(
      'Impossible de supprimer une diffusion déjà publiée sur Facebook.',
      409,
    );
  }

  const zernioPostId = typeof row.zernio_post_id === 'string' ? row.zernio_post_id.trim() : '';
  if (zernioPostId && currentStatus !== 'cancelled' && currentStatus !== 'failed') {
    if (!client) {
      throw new FacebookPublicationError(
        'Le service de diffusion Facebook n’est pas encore configuré sur le serveur.',
        400,
      );
    }
    await deleteZernioPost(client, zernioPostId);
  }

  await pool.query(
    'DELETE FROM koinonia_facebook_publications WHERE id = $1',
    [publicationId],
  );
}

export async function getFacebookPublicationsForBreakfastIds(
  pool: Database,
  breakfastIds: string[],
): Promise<Map<string, FacebookPublicationRecord[]>> {
  const grouped = new Map<string, FacebookPublicationRecord[]>();
  if (!breakfastIds.length) return grouped;
  try {
    const res = await pool.query(
      `SELECT *
       FROM koinonia_facebook_publications
       WHERE breakfast_id = ANY($1::text[])
       ORDER BY created_at ASC`,
      [breakfastIds],
      { retryRead: true },
    );
    for (const raw of res.rows ?? []) {
      const record = mapPublicationRow(raw as Record<string, unknown>);
      if (!record.breakfastId) continue;
      const list = grouped.get(record.breakfastId) ?? [];
      list.push(record);
      grouped.set(record.breakfastId, list);
    }
    return grouped;
  } catch (error) {
    if ((error as { code?: string }).code === '42P01') return grouped;
    throw error;
  }
}

export function requiredFacebookFormatsForBreakfast(row: Pick<DbBreakfastRow, 'format'>): Array<'video' | 'reading'> {
  if (row.format === 'both') return ['video', 'reading'];
  if (row.format === 'video') return ['video'];
  return ['reading'];
}

export async function resolveConfiguredTarget(
  pool: Database,
  config: Pick<Config, 'ZERNIO_FACEBOOK_ACCOUNT_ID' | 'ZERNIO_FACEBOOK_PAGE_ID'>,
  client: ZernioSdkLike,
  refreshPages = false,
) {
  const saved = await getFacebookSettings(pool);
  const preferredAccountId = saved.accountId || config.ZERNIO_FACEBOOK_ACCOUNT_ID || null;
  const preferredPageId = saved.pageId || config.ZERNIO_FACEBOOK_PAGE_ID || null;
  const discovery = await discoverFacebookAccountsAndPages(client, preferredAccountId, preferredPageId, refreshPages);
  return { saved, discovery };
}

const inFlightBreakfastPublishes = new Map<string, Promise<PublishBreakfastFacebookSummary>>();

export async function publishBreakfastToFacebook(options: {
  pool: Database;
  config: Pick<Config, 'DATA_DIR' | 'ZERNIO_API_KEY' | 'ZERNIO_FACEBOOK_ACCOUNT_ID' | 'ZERNIO_FACEBOOK_PAGE_ID'>;
  r2?: R2Storage | null;
  row: DbBreakfastRow;
  zernioClient?: ZernioSdkLike | null;
  adminUserId?: string;
  force?: boolean;
}): Promise<PublishBreakfastFacebookSummary> {
  const lockKey = `${options.row.id}:${options.force ? 'force' : 'auto'}`;
  const existingPromise = inFlightBreakfastPublishes.get(lockKey);
  if (existingPromise) return existingPromise;

  const task = executePublishBreakfastToFacebook(options).finally(() => {
    inFlightBreakfastPublishes.delete(lockKey);
  });
  inFlightBreakfastPublishes.set(lockKey, task);
  return task;
}

async function executePublishBreakfastToFacebook(options: {
  pool: Database;
  config: Pick<Config, 'DATA_DIR' | 'ZERNIO_API_KEY' | 'ZERNIO_FACEBOOK_ACCOUNT_ID' | 'ZERNIO_FACEBOOK_PAGE_ID'>;
  r2?: R2Storage | null;
  row: DbBreakfastRow;
  zernioClient?: ZernioSdkLike | null;
  adminUserId?: string;
  force?: boolean;
}): Promise<PublishBreakfastFacebookSummary> {
  const { pool, config, r2 = null, row, adminUserId, force = false } = options;
  const client = options.zernioClient !== undefined
    ? options.zernioClient
    : (config.ZERNIO_API_KEY ? createZernioClient(config.ZERNIO_API_KEY) : null);

  const existingMap = await getFacebookPublicationsForBreakfastIds(pool, [row.id]);
  const existing = existingMap.get(row.id) ?? [];

  if (!client) {
    return {
      attempted: false,
      skippedReason: 'not_configured',
      message: 'Le service de diffusion Facebook n’est pas encore configuré sur le serveur.',
      publications: existing,
    };
  }

  const targetFormats = requiredFacebookFormatsForBreakfast(row);
  const pendingFormats = force
    ? targetFormats
    : targetFormats.filter(kind => existing.find(item => item.formatKind === kind)?.status !== 'published');

  if (!pendingFormats.length) {
    return {
      attempted: false,
      skippedReason: 'already_published',
      publications: existing,
    };
  }

  let accountId: string | null = null;
  let pageId: string | null = null;
  try {
    const { discovery } = await resolveConfiguredTarget(pool, config, client);
    if (!discovery.connected || !discovery.selectedAccount) {
      for (const kind of pendingFormats) {
        await upsertBreakfastFacebookPublication(pool, {
          breakfastId: row.id,
          formatKind: kind,
          content: kind === 'video' ? buildBreakfastFacebookVideoContent(row) : buildBreakfastFacebookReadingContent(row),
          mediaType: kind === 'video' ? 'video' : (row.cover_key ? 'image' : 'none'),
          status: 'failed',
          errorMessage: 'Aucune page Facebook connectée sur le service de diffusion.',
          createdBy: adminUserId ?? null,
        });
      }
      const updated = (await getFacebookPublicationsForBreakfastIds(pool, [row.id])).get(row.id) ?? [];
      return {
        attempted: true,
        skippedReason: 'no_account',
        message: 'Aucune page Facebook connectée sur le service de diffusion.',
        publications: updated,
      };
    }
    accountId = discovery.selectedAccount.accountId;
    pageId = discovery.selectedPageId;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Erreur de découverte du compte Facebook.';
    for (const kind of pendingFormats) {
      await upsertBreakfastFacebookPublication(pool, {
        breakfastId: row.id,
        formatKind: kind,
        content: kind === 'video' ? buildBreakfastFacebookVideoContent(row) : buildBreakfastFacebookReadingContent(row),
        mediaType: kind === 'video' ? 'video' : (row.cover_key ? 'image' : 'none'),
        status: 'failed',
        errorMessage: message,
        createdBy: adminUserId ?? null,
      });
    }
    const updated = (await getFacebookPublicationsForBreakfastIds(pool, [row.id])).get(row.id) ?? [];
    return { attempted: true, message, publications: updated };
  }

  for (const kind of pendingFormats) {
    const content = kind === 'video'
      ? buildBreakfastFacebookVideoContent(row)
      : buildBreakfastFacebookReadingContent(row);

    try {
      if (kind === 'video') {
        const videoUrl = await resolveBreakfastMediaDirectUrl(client, {
          r2,
          dataDir: config.DATA_DIR,
          breakfastId: row.id,
          kind: 'video',
          mediaType: 'video',
          key: row.video_key,
        });
        if (!videoUrl) {
          throw new ZernioIntegrationError('Vidéo indisponible pour la diffusion Facebook.', 400);
        }
        const thumbUrl = await resolveBreakfastMediaDirectUrl(client, {
          r2,
          dataDir: config.DATA_DIR,
          breakfastId: row.id,
          kind: 'image',
          mediaType: row.thumbnail_key ? 'thumbnail' : 'cover',
          key: row.thumbnail_key || row.cover_key,
        });

        const outcome = await createFacebookPost(client, {
          accountId,
          pageId,
          content,
          title: row.title,
          mediaItems: [{ type: 'video', url: videoUrl, ...(thumbUrl ? { thumbnail: thumbUrl } : {}) }],
          idempotencyKey: force ? `koinonia-bf-${row.id}-video-${Date.now()}` : `koinonia-bf-${row.id}-video`,
          externalId: `koinonia:breakfast:${row.id}:video`,
        });

        await upsertBreakfastFacebookPublication(pool, {
          breakfastId: row.id,
          formatKind: 'video',
          zernioPostId: outcome.zernioPostId,
          accountId,
          pageId,
          platformPostId: outcome.platformPostId,
          platformPostUrl: outcome.platformPostUrl,
          content,
          mediaType: 'video',
          status: outcome.status,
          errorMessage: null,
          scheduledFor: outcome.scheduledFor,
          publishedAt: outcome.publishedAt ?? new Date().toISOString(),
          createdBy: adminUserId ?? null,
        });
      } else {
        const imageKey = row.cover_key || row.thumbnail_key;
        const imageUrl = await resolveBreakfastMediaDirectUrl(client, {
          r2,
          dataDir: config.DATA_DIR,
          breakfastId: row.id,
          kind: 'image',
          mediaType: row.cover_key ? 'cover' : 'thumbnail',
          key: imageKey,
        });

        const outcome = await createFacebookPost(client, {
          accountId,
          pageId,
          content,
          title: row.title,
          ...(imageUrl ? { mediaItems: [{ type: 'image', url: imageUrl }] } : {}),
          idempotencyKey: force ? `koinonia-bf-${row.id}-reading-${Date.now()}` : `koinonia-bf-${row.id}-reading`,
          externalId: `koinonia:breakfast:${row.id}:reading`,
        });

        await upsertBreakfastFacebookPublication(pool, {
          breakfastId: row.id,
          formatKind: 'reading',
          zernioPostId: outcome.zernioPostId,
          accountId,
          pageId,
          platformPostId: outcome.platformPostId,
          platformPostUrl: outcome.platformPostUrl,
          content,
          mediaType: imageUrl ? 'image' : 'none',
          status: outcome.status,
          errorMessage: null,
          scheduledFor: outcome.scheduledFor,
          publishedAt: outcome.publishedAt ?? new Date().toISOString(),
          createdBy: adminUserId ?? null,
        });
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Échec de publication Facebook.';
      await upsertBreakfastFacebookPublication(pool, {
        breakfastId: row.id,
        formatKind: kind,
        accountId,
        pageId,
        content,
        mediaType: kind === 'video' ? 'video' : (row.cover_key || row.thumbnail_key ? 'image' : 'none'),
        status: 'failed',
        errorMessage,
        createdBy: adminUserId ?? null,
      });
    }
  }

  const finalPublications = (await getFacebookPublicationsForBreakfastIds(pool, [row.id])).get(row.id) ?? [];
  return {
    attempted: true,
    publications: finalPublications,
  };
}
