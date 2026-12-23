import { randomBytes } from 'node:crypto';
import type { Database } from './db.js';
import { wakeBreakfastNotifications } from './breakfast-notifications.js';
import { resolveBibleVerseReference } from './bible-reference.js';
import type { R2Storage } from './r2.js';
import type { BreakfastFormat, BreakfastItem } from './breakfasts.js';

export type BreakfastStatus = 'published' | 'scheduled' | 'draft' | 'archived';

export type DbBreakfastRow = {
  id: string;
  title: string;
  summary: string;
  body: string;
  prayer: string;
  author: string;
  scripture_ref: string;
  scripture_text: string;
  daily_verse_ref?: string;
  daily_verse_ref_en?: string;
  tags: string[];
  format: BreakfastFormat;
  status: BreakfastStatus;
  published_on: string | Date | null;
  publish_time: string;
  duration_seconds: number;
  video_key: string | null;
  audio_key: string | null;
  pdf_key: string | null;
  thumbnail_key: string | null;
  cover_key: string | null;
  video_size_bytes: string | number;
  video_original_bytes: string | number;
  created_by: string | null;
  updated_by: string | null;
  created_at: string | Date;
  updated_at: string | Date;
  revision?: string;
};

export type BreakfastFacebookPublicationSummary = {
  id: string;
  formatKind: 'video' | 'reading' | 'manual';
  status: 'published' | 'scheduled' | 'failed' | 'pending' | 'cancelled';
  platformPostUrl: string | null;
  errorMessage: string | null;
  publishedAt: string | null;
};

export type AdminBreakfastRecord = BreakfastItem & {
  status: BreakfastStatus;
  publishTime: string;
  source: 'database';
  hasVideo: boolean;
  hasAudio: boolean;
  hasPdf: boolean;
  hasThumbnail: boolean;
  hasCover: boolean;
  videoSizeBytes: number;
  videoOriginalBytes: number;
  storage: 'r2' | 'local';
  createdAt?: string;
  updatedAt?: string;
  pendingVideoJob?: {
    id: string;
    status: string;
    stageLabel: string;
    progress: number;
    errorMessage?: string;
  };
  facebookPublications?: BreakfastFacebookPublicationSummary[];
};

export type BreakfastWriteInput = {
  id?: string;
  title: string;
  summary?: string;
  text?: string;
  prayer?: string;
  author?: string;
  scriptureRef?: string;
  scriptureText?: string;
  dailyVerseRef?: string;
  dailyVerseRefEn?: string;
  tags?: string[];
  format: BreakfastFormat;
  status: BreakfastStatus;
  publishedOn?: string | null;
  publishTime?: string;
  durationSeconds?: number;
};

const DOUALA_TZ = 'Africa/Douala';

export function hasQueryPool(pool: unknown): pool is Database {
  return Boolean(pool && typeof (pool as Database).query === 'function');
}

export function doualaTodayIso(now = new Date()): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: DOUALA_TZ }).format(now);
}

export function isValidCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

export function scheduledPublishMs(
  publishedOn: string | null | undefined,
  publishTime: string | null | undefined,
): number | undefined {
  if (!publishedOn || !isValidCalendarDate(publishedOn)) return undefined;
  const time = publishTime && /^([01]\d|2[0-3]):[0-5]\d$/.test(publishTime) ? publishTime : '06:00';
  const targetMs = Date.parse(`${publishedOn}T${time}:00+01:00`);
  return Number.isFinite(targetMs) ? targetMs : undefined;
}

export function toIsoDate(value: string | Date | null | undefined): string | undefined {
  if (!value) return undefined;
  if (value instanceof Date) {
    return new Intl.DateTimeFormat('sv-SE', { timeZone: DOUALA_TZ }).format(value);
  }
  const str = String(value);
  return str.length >= 10 ? str.slice(0, 10) : undefined;
}

function formatDurationLabel(seconds: number, format: BreakfastFormat): string {
  if (seconds > 0) {
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  }
  return format === 'text' ? 'Lecture' : '0:00';
}

function formatReadTime(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const words = trimmed.split(/\s+/).length;
  return `${Math.max(1, Math.ceil(words / 200))} min de lecture`;
}

export function slugifyBreakfastTitle(title: string): string {
  const base = title
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base || 'breakfast';
}

export function isScheduledDue(publishedOn: string | undefined, publishTime: string): boolean {
  const targetMs = scheduledPublishMs(publishedOn, publishTime);
  return targetMs !== undefined && targetMs <= Date.now();
}

export function isRowVisibleToMobile(row: DbBreakfastRow): boolean {
  if (row.status === 'published') return true;
  if (row.status === 'scheduled') {
    return isScheduledDue(toIsoDate(row.published_on), row.publish_time);
  }
  return false;
}

export function dbRowToBreakfastItem(row: DbBreakfastRow, baseUrl: string): BreakfastItem {
  const publishedOn = toIsoDate(row.published_on) ?? toIsoDate(row.created_at) ?? new Intl.DateTimeFormat('sv-SE', { timeZone: DOUALA_TZ }).format(new Date());
  const dateObj = new Date(`${publishedOn}T12:00:00Z`);
  const dateLabel = Number.isNaN(dateObj.getTime())
    ? publishedOn
    : dateObj.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', timeZone: DOUALA_TZ });
  const formattedDate = Number.isNaN(dateObj.getTime())
    ? publishedOn
    : dateObj.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: DOUALA_TZ });

  const url = `${baseUrl}/api/breakfasts/${encodeURIComponent(row.id)}`;
  const version = encodeURIComponent(String(new Date(row.updated_at).getTime()));
  const durationSeconds = Number(row.duration_seconds ?? 0);

  const dailyVerseRef = (row.daily_verse_ref ?? '').trim();
  const resolvedDailyVerse = dailyVerseRef ? resolveBibleVerseReference(dailyVerseRef, 'lsg') : null;
  const dailyVerseRefEn = (row.daily_verse_ref_en ?? '').trim();
  const resolvedDailyVerseEn = dailyVerseRefEn ? resolveBibleVerseReference(dailyVerseRefEn, 'nkjv') : null;

  return {
    id: row.id,
    title: row.title,
    date: dateLabel,
    formattedDate,
    duration: formatDurationLabel(durationSeconds, row.format),
    readTime: formatReadTime(row.body),
    format: row.format,
    scriptureRef: row.scripture_ref,
    scriptureText: row.scripture_text,
    ...(dailyVerseRef ? { dailyVerseRef } : {}),
    ...(resolvedDailyVerse ? { dailyVerse: resolvedDailyVerse } : {}),
    ...(dailyVerseRefEn ? { dailyVerseRefEn } : {}),
    ...(resolvedDailyVerseEn ? { dailyVerseEn: resolvedDailyVerseEn } : {}),
    author: row.author || 'Koinonia',
    tags: Array.isArray(row.tags) ? row.tags : [],
    summary: row.summary,
    text: row.body,
    prayer: row.prayer,
    videoDurationSeconds: durationSeconds,
    publishedOn,
    publishTime: row.publish_time || '06:00',
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    ...(row.cover_key ? { coverUrl: `${url}/media/cover?v=${version}` } : {}),
    ...((row.thumbnail_key || row.video_key) ? { thumbnailUrl: `${url}/media/thumbnail?v=${version}` } : {}),
    ...(row.video_key ? { videoUrl: `${url}/media/video` } : {}),
    ...(row.audio_key ? { audioUrl: `${url}/media/audio` } : {}),
    ...((row.pdf_key || row.format !== 'video' || row.body.trim().length > 0) ? { pdfUrl: `${url}/download/pdf` } : {}),
  };
}

export function dbRowToAdminRecord(row: DbBreakfastRow, baseUrl: string, r2: R2Storage | null): AdminBreakfastRecord {
  const item = dbRowToBreakfastItem(row, baseUrl);
  const media = `/api/admin/breakfasts/${encodeURIComponent(row.id)}/media`;
  const version = encodeURIComponent(String(new Date(row.updated_at).getTime()));
  return {
    ...item,
    coverUrl: row.cover_key ? `${media}/cover?v=${version}` : undefined,
    thumbnailUrl: (row.thumbnail_key || row.video_key) ? `${media}/thumbnail?v=${version}` : undefined,
    videoUrl: row.video_key ? `${media}/video?v=${version}` : undefined,
    audioUrl: row.audio_key ? `${media}/audio` : undefined,
    pdfUrl: row.pdf_key ? `${media}/pdf` : undefined,
    status: row.status,
    publishTime: row.publish_time || '06:00',
    source: 'database',
    hasVideo: Boolean(row.video_key),
    hasAudio: Boolean(row.audio_key),
    hasPdf: Boolean(row.pdf_key),
    hasThumbnail: Boolean(row.thumbnail_key || row.video_key),
    hasCover: Boolean(row.cover_key),
    videoSizeBytes: Number(row.video_size_bytes ?? 0),
    videoOriginalBytes: Number(row.video_original_bytes ?? 0),
    storage: r2 ? 'r2' : 'local',
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

const COLUMNS = `
  id, title, summary, body, prayer, author, scripture_ref, scripture_text, tags,
  format, status, published_on::text AS published_on, publish_time, duration_seconds,
  video_key, audio_key, pdf_key, thumbnail_key, cover_key,
  video_size_bytes, video_original_bytes, daily_verse_ref, daily_verse_ref_en, created_by, updated_by, created_at, updated_at, updated_at::text AS revision
`;

const promotionListeners = new Set<(rows: DbBreakfastRow[], pool: unknown) => void | Promise<void>>();

export function registerBreakfastPromotionListener(
  listener: (rows: DbBreakfastRow[], pool: unknown) => void | Promise<void>,
): () => void {
  promotionListeners.add(listener);
  return () => promotionListeners.delete(listener);
}

export async function promoteDueScheduledBreakfasts(pool: unknown): Promise<DbBreakfastRow[]> {
  if (!hasQueryPool(pool)) return [];
  try {
    const res = await pool.query(
      `UPDATE koinonia_breakfasts
       SET status = 'published', updated_at = now()
       WHERE status = 'scheduled'
         AND published_on IS NOT NULL
         AND (
           published_on + CASE
             WHEN publish_time ~ '^([01]\\d|2[0-3]):[0-5]\\d$' THEN publish_time::time
             ELSE TIME '06:00'
           END
         ) AT TIME ZONE 'Africa/Douala' <= now()
         AND NOT EXISTS (
           SELECT 1
           FROM koinonia_media_job_breakfasts mjb
           JOIN koinonia_media_jobs j ON j.id = mjb.job_id
           WHERE mjb.breakfast_id = koinonia_breakfasts.id
             AND j.status <> 'completed'
         )
       RETURNING ${COLUMNS}`,
      [],
    );
    const promoted = (res.rows ?? []) as DbBreakfastRow[];
    if (promoted.length) {
      wakeBreakfastNotifications();
      for (const listener of promotionListeners) {
        try {
          void Promise.resolve(listener(promoted, pool)).catch(err => {
            console.error('[BREAKFAST-PROMOTE] Erreur post-publication :', err);
          });
        } catch (err) {
          console.error('[BREAKFAST-PROMOTE] Erreur post-publication :', err);
        }
      }
    }
    return promoted;
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === '42P01') return [];
    throw error;
  }
}

function rowTimestampMs(value: string | Date | undefined): number {
  if (!value) return 0;
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : 0;
}

export function compareBreakfastRowsNewestFirst(a: DbBreakfastRow, b: DbBreakfastRow): number {
  const dateA = toIsoDate(a.published_on) ?? toIsoDate(a.created_at) ?? '';
  const dateB = toIsoDate(b.published_on) ?? toIsoDate(b.created_at) ?? '';
  if (dateA !== dateB) return dateB.localeCompare(dateA);

  const timeA = /^([01]\d|2[0-3]):[0-5]\d$/.test(a.publish_time) ? a.publish_time : '06:00';
  const timeB = /^([01]\d|2[0-3]):[0-5]\d$/.test(b.publish_time) ? b.publish_time : '06:00';
  if (timeA !== timeB) return timeB.localeCompare(timeA);

  const updatedDiff = rowTimestampMs(b.updated_at) - rowTimestampMs(a.updated_at);
  if (updatedDiff !== 0) return updatedDiff;

  return rowTimestampMs(b.created_at) - rowTimestampMs(a.created_at);
}

export async function queryAllDbBreakfastRows(pool: unknown): Promise<DbBreakfastRow[]> {
  if (!hasQueryPool(pool)) return [];
  try {
    const res = await pool.query(
      `SELECT ${COLUMNS} FROM koinonia_breakfasts
       ORDER BY published_on DESC NULLS LAST,
                COALESCE(NULLIF(publish_time, ''), '06:00') DESC,
                updated_at DESC,
                created_at DESC`,
      [],
      { retryRead: true },
    );
    const rows = (res.rows ?? []) as DbBreakfastRow[];
    if (!rows.some(row => row.status === 'scheduled' && isScheduledDue(toIsoDate(row.published_on), row.publish_time))) {
      return [...rows].sort(compareBreakfastRowsNewestFirst);
    }
    const promoted = await promoteDueScheduledBreakfasts(pool);
    if (!promoted.length) return [...rows].sort(compareBreakfastRowsNewestFirst);
    const byId = new Map(promoted.map(row => [row.id, row]));
    return rows.map(row => byId.get(row.id) ?? row).sort(compareBreakfastRowsNewestFirst);
  } catch (error) {
    const code = (error as { code?: string })?.code;
    // Table non encore migrée dans un environnement vierge : ne pas bloquer le catalogue seed.
    if (code === '42P01') return [];
    throw error;
  }
}

export async function queryDbBreakfastById(pool: unknown, id: string): Promise<DbBreakfastRow | undefined> {
  if (!hasQueryPool(pool)) return undefined;
  try {
    const res = await pool.query(
      `SELECT ${COLUMNS} FROM koinonia_breakfasts WHERE id = $1`,
      [id.toLowerCase()],
      { retryRead: true },
    );
    const row = res.rows?.[0] as DbBreakfastRow | undefined;
    if (row && row.status === 'scheduled' && isScheduledDue(toIsoDate(row.published_on), row.publish_time)) {
      const promoted = await promoteDueScheduledBreakfasts(pool);
      return promoted.find(item => item.id === row.id) ?? row;
    }
    return row;
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === '42P01') return undefined;
    throw error;
  }
}

export async function findNextScheduledPublishAt(pool: unknown): Promise<string | undefined> {
  if (!hasQueryPool(pool)) return undefined;
  try {
    const res = await pool.query(
      `SELECT ${COLUMNS} FROM koinonia_breakfasts WHERE status = 'scheduled' AND published_on IS NOT NULL`,
      [],
      { retryRead: true },
    );
    const now = Date.now();
    let earliest: number | undefined;
    for (const row of (res.rows ?? []) as DbBreakfastRow[]) {
      if (row.status !== 'scheduled') continue;
      const ms = scheduledPublishMs(toIsoDate(row.published_on), row.publish_time);
      if (ms !== undefined && ms > now && (earliest === undefined || ms < earliest)) {
        earliest = ms;
      }
    }
    return earliest !== undefined ? new Date(earliest).toISOString() : undefined;
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === '42P01') return undefined;
    throw error;
  }
}

export async function listPublishedBreakfasts(pool: Database, baseUrl: string): Promise<BreakfastItem[]> {
  const rows = await queryAllDbBreakfastRows(pool);
  return rows.filter(isRowVisibleToMobile).map(row => dbRowToBreakfastItem(row, baseUrl));
}

export async function findFeaturedMobileBreakfast(pool: Database, baseUrl: string): Promise<BreakfastItem | undefined> {
  const items = await listPublishedBreakfasts(pool, baseUrl);
  const today = doualaTodayIso();
  const todaysItems = items.filter(item => item.publishedOn === today);
  return todaysItems[0] ?? items[0];
}

export async function listAdminBreakfasts(pool: Database, baseUrl: string, r2: R2Storage | null): Promise<AdminBreakfastRecord[]> {
  const rows = await queryAllDbBreakfastRows(pool);
  return rows.map(row => dbRowToAdminRecord(row, baseUrl, r2));
}

export async function allocateBreakfastId(pool: Database, title: string, requestedId?: string): Promise<string> {
  if (requestedId) {
    const clean = requestedId.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    if (clean.length >= 2) {
      const existing = await queryDbBreakfastById(pool, clean);
      if (!existing) return clean;
    }
  }
  const base = slugifyBreakfastTitle(title);
  const existing = await queryDbBreakfastById(pool, base);
  if (!existing) return base;
  return `${base}-${randomBytes(3).toString('hex')}`;
}

export async function insertBreakfast(
  pool: Database,
  input: BreakfastWriteInput,
  adminUserId: string,
  media: MediaKeysPatch = {},
): Promise<DbBreakfastRow> {
  const id = await allocateBreakfastId(pool, input.title, input.id);
  const publishedOn = input.publishedOn || (input.status === 'published' ? doualaTodayIso() : null);
  const res = await pool.query(
    `INSERT INTO koinonia_breakfasts (
      id, title, summary, body, prayer, author, scripture_ref, scripture_text, tags,
      format, status, published_on, publish_time, duration_seconds, created_by, updated_by,
      video_key, audio_key, pdf_key, thumbnail_key, cover_key, video_size_bytes, video_original_bytes, daily_verse_ref, daily_verse_ref_en
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $15,
      $16, $17, $18, $19, $20, $21, $22, $23, $24)
    RETURNING ${COLUMNS}`,
    [
      id,
      input.title.trim(),
      (input.summary ?? '').trim(),
      input.text ?? '',
      (input.prayer ?? '').trim(),
      (input.author ?? 'Koinonia').trim() || 'Koinonia',
      (input.scriptureRef ?? '').trim(),
      (input.scriptureText ?? '').trim(),
      input.tags ?? [],
      input.format,
      input.status,
      publishedOn,
      input.publishTime ?? '06:00',
      Math.max(0, Math.round(media.durationSeconds ?? input.durationSeconds ?? 0)),
      adminUserId,
      media.videoKey ?? null, media.audioKey ?? null, media.pdfKey ?? null, media.thumbnailKey ?? null, media.coverKey ?? null,
      media.videoSizeBytes ?? 0, media.videoOriginalBytes ?? 0,
      (input.dailyVerseRef ?? '').trim(),
      (input.dailyVerseRefEn ?? '').trim(),
    ],
  );
  const created = res.rows[0] as DbBreakfastRow;
  if (created.status === 'published') wakeBreakfastNotifications();
  return created;
}

export async function updateBreakfast(
  pool: Database,
  current: DbBreakfastRow,
  input: Partial<BreakfastWriteInput>,
  adminUserId: string,
  media: MediaKeysPatch = {},
): Promise<DbBreakfastRow | undefined> {
  const nextStatus = input.status !== undefined ? input.status : current.status;
  const nextPublishedOn = input.publishedOn !== undefined
    ? (input.publishedOn || (nextStatus === 'published' ? doualaTodayIso() : null))
    : (current.published_on ?? (nextStatus === 'published' ? doualaTodayIso() : null));
  const res = await pool.query(
    `UPDATE koinonia_breakfasts SET
      title = $2,
      summary = $3,
      body = $4,
      prayer = $5,
      author = $6,
      scripture_ref = $7,
      scripture_text = $8,
      tags = $9,
      format = $10,
      status = $11,
      published_on = $12,
      publish_time = $13,
      duration_seconds = $14,
      updated_by = $15,
      video_key = $16, audio_key = $17, pdf_key = $18, thumbnail_key = $19, cover_key = $20,
      video_size_bytes = $21, video_original_bytes = $22, daily_verse_ref = $24, daily_verse_ref_en = $25,
      updated_at = now()
    WHERE id = $1 AND updated_at = $23
    RETURNING ${COLUMNS}`,
    [
      current.id,
      input.title !== undefined ? input.title.trim() : current.title,
      input.summary !== undefined ? input.summary.trim() : current.summary,
      input.text !== undefined ? input.text : current.body,
      input.prayer !== undefined ? input.prayer.trim() : current.prayer,
      input.author !== undefined ? (input.author.trim() || 'Koinonia') : current.author,
      input.scriptureRef !== undefined ? input.scriptureRef.trim() : current.scripture_ref,
      input.scriptureText !== undefined ? input.scriptureText.trim() : current.scripture_text,
      input.tags !== undefined ? input.tags : current.tags,
      input.format !== undefined ? input.format : current.format,
      nextStatus,
      nextPublishedOn,
      input.publishTime !== undefined ? input.publishTime : current.publish_time,
      media.durationSeconds ?? input.durationSeconds ?? current.duration_seconds,
      adminUserId,
      media.videoKey === undefined ? current.video_key : media.videoKey,
      media.audioKey === undefined ? current.audio_key : media.audioKey,
      media.pdfKey === undefined ? current.pdf_key : media.pdfKey,
      media.thumbnailKey === undefined ? current.thumbnail_key : media.thumbnailKey,
      media.coverKey === undefined ? current.cover_key : media.coverKey,
      media.videoSizeBytes ?? current.video_size_bytes,
      media.videoOriginalBytes ?? current.video_original_bytes,
      current.revision ?? current.updated_at,
      input.dailyVerseRef !== undefined ? input.dailyVerseRef.trim() : (current.daily_verse_ref ?? ''),
      input.dailyVerseRefEn !== undefined ? input.dailyVerseRefEn.trim() : (current.daily_verse_ref_en ?? ''),
    ],
  );
  const updated = res.rows[0] as DbBreakfastRow | undefined;
  if (updated?.status === 'published' && current.status !== 'published') {
    wakeBreakfastNotifications();
  }
  return updated;
}

export type MediaKeysPatch = {
  videoKey?: string | null;
  audioKey?: string | null;
  pdfKey?: string | null;
  thumbnailKey?: string | null;
  coverKey?: string | null;
  durationSeconds?: number;
  videoSizeBytes?: number;
  videoOriginalBytes?: number;
};

export async function deleteBreakfast(pool: Database, row: DbBreakfastRow): Promise<boolean> {
  const result = await pool.query(
    'DELETE FROM koinonia_breakfasts WHERE id = $1 AND updated_at = $2',
    [row.id, row.revision ?? row.updated_at],
  );
  return (result.rowCount ?? 0) > 0;
}
