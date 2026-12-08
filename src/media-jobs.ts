import { notifyBreakfastScheduleChanged } from './cron.js';
import { hasQueryPool, promoteDueScheduledBreakfasts } from './breakfasts-repository.js';
import type { Database } from './db.js';
import type { R2Storage } from './r2.js';

export const MEDIA_JOB_STATUSES = [
  'queued',
  'compressing',
  'extracting_audio',
  'extracting_thumbnail',
  'uploading',
  'completed',
  'failed',
] as const;

export type MediaJobStatus = typeof MEDIA_JOB_STATUSES[number];
export type MediaJobKind = 'image' | 'video' | 'pdf' | 'audio';

export type MediaJobItemSummary = {
  key: string;
  name: string;
  url: string;
  thumbnailUrl?: string;
  kind: MediaJobKind;
  mime: string;
  size: number;
  modifiedAt?: string;
};

export type MediaJobCompressionSummary = {
  originalBytes: number;
  compressedBytes: number;
  savedBytes: number;
  savedPercent: number;
  durationSeconds: number;
  storage: 'r2';
};

export type MediaJobRecord = {
  id: string;
  kind: MediaJobKind;
  filename: string;
  status: MediaJobStatus;
  stageLabel: string;
  progress: number;
  mediaKey?: string;
  audioKey?: string;
  thumbnailKey?: string;
  durationSeconds: number;
  originalBytes: number;
  compressedBytes: number;
  errorMessage?: string;
  item?: MediaJobItemSummary;
  compression?: MediaJobCompressionSummary;
  createdAt: string;
  updatedAt: string;
};

type DbMediaJobRow = {
  id: string;
  kind: MediaJobKind;
  filename: string;
  status: MediaJobStatus;
  stage_label: string;
  progress: number;
  media_key: string | null;
  audio_key: string | null;
  thumbnail_key: string | null;
  duration_seconds: number | string;
  original_bytes: number | string;
  compressed_bytes: number | string;
  error_message: string | null;
  created_by: string | null;
  created_at: string | Date;
  updated_at: string | Date;
};

type MemoryJobStore = {
  jobs: Map<string, DbMediaJobRow>;
  links: Map<string, Set<string>>;
};

const memoryByStorage = new WeakMap<object, MemoryJobStore>();

function memoryStore(key: object | null | undefined): MemoryJobStore {
  const token = key ?? fallbackKey;
  let store = memoryByStorage.get(token);
  if (!store) {
    store = { jobs: new Map(), links: new Map() };
    memoryByStorage.set(token, store);
  }
  return store;
}

const fallbackKey = {};

const SELECT_JOB_COLUMNS = `
  id, kind, filename, status, stage_label, progress,
  media_key, audio_key, thumbnail_key, duration_seconds,
  original_bytes, compressed_bytes, error_message,
  created_by, created_at, updated_at
`;

function isoTimestamp(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function isActiveMediaJobStatus(status: MediaJobStatus): boolean {
  return status !== 'completed' && status !== 'failed';
}

export function toMediaJobRecord(
  row: DbMediaJobRow,
  buildLibraryItem?: (obj: { key: string; size: number; modifiedAt?: string }) => MediaJobItemSummary | undefined,
): MediaJobRecord {
  const originalBytes = Number(row.original_bytes ?? 0);
  const compressedBytes = Number(row.compressed_bytes ?? 0);
  const durationSeconds = Number(row.duration_seconds ?? 0);
  const updatedAt = isoTimestamp(row.updated_at);
  const item = row.status === 'completed' && row.media_key && buildLibraryItem
    ? buildLibraryItem({ key: row.media_key, size: compressedBytes || originalBytes, modifiedAt: updatedAt })
    : undefined;
  const savedBytes = Math.max(0, originalBytes - compressedBytes);
  const savedPercent = originalBytes > 0 ? Math.round((savedBytes / originalBytes) * 100) : 0;

  return {
    id: row.id,
    kind: row.kind,
    filename: row.filename,
    status: row.status,
    stageLabel: row.stage_label,
    progress: Number(row.progress ?? 0),
    ...(row.media_key ? { mediaKey: row.media_key } : {}),
    ...(row.audio_key ? { audioKey: row.audio_key } : {}),
    ...(row.thumbnail_key ? { thumbnailKey: row.thumbnail_key } : {}),
    durationSeconds,
    originalBytes,
    compressedBytes,
    ...(row.error_message ? { errorMessage: row.error_message } : {}),
    ...(item ? { item } : {}),
    ...(row.kind === 'video' && row.status === 'completed' ? {
      compression: {
        originalBytes,
        compressedBytes,
        savedBytes,
        savedPercent,
        durationSeconds,
        storage: 'r2' as const,
      },
    } : {}),
    createdAt: isoTimestamp(row.created_at),
    updatedAt,
  };
}

export async function createMediaJob(
  pool: Database | null | undefined,
  storage: R2Storage | null,
  input: {
    id: string;
    kind: MediaJobKind;
    filename: string;
    status: MediaJobStatus;
    stageLabel: string;
    progress: number;
    originalBytes?: number;
    createdBy?: string | null;
  },
  buildLibraryItem?: (obj: { key: string; size: number; modifiedAt?: string }) => MediaJobItemSummary | undefined,
): Promise<MediaJobRecord> {
  if (!hasQueryPool(pool)) {
    const now = new Date();
    const row: DbMediaJobRow = {
      id: input.id,
      kind: input.kind,
      filename: input.filename,
      status: input.status,
      stage_label: input.stageLabel,
      progress: input.progress,
      media_key: null,
      audio_key: null,
      thumbnail_key: null,
      duration_seconds: 0,
      original_bytes: input.originalBytes ?? 0,
      compressed_bytes: 0,
      error_message: null,
      created_by: input.createdBy ?? null,
      created_at: now,
      updated_at: now,
    };
    memoryStore(storage).jobs.set(input.id, row);
    return toMediaJobRecord(row, buildLibraryItem);
  }

  const res = await pool.query(
    `INSERT INTO koinonia_media_jobs (
      id, kind, filename, status, stage_label, progress, original_bytes, created_by
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    RETURNING ${SELECT_JOB_COLUMNS}`,
    [
      input.id,
      input.kind,
      input.filename,
      input.status,
      input.stageLabel,
      input.progress,
      input.originalBytes ?? 0,
      input.createdBy ?? null,
    ],
  );
  return toMediaJobRecord(res.rows[0] as DbMediaJobRow, buildLibraryItem);
}

export async function updateMediaJob(
  pool: Database | null | undefined,
  storage: R2Storage | null,
  id: string,
  patch: {
    status?: MediaJobStatus;
    stageLabel?: string;
    progress?: number;
    mediaKey?: string | null;
    audioKey?: string | null;
    thumbnailKey?: string | null;
    durationSeconds?: number;
    originalBytes?: number;
    compressedBytes?: number;
    errorMessage?: string | null;
  },
  buildLibraryItem?: (obj: { key: string; size: number; modifiedAt?: string }) => MediaJobItemSummary | undefined,
): Promise<MediaJobRecord | undefined> {
  if (!hasQueryPool(pool)) {
    const store = memoryStore(storage);
    const current = store.jobs.get(id);
    if (!current) return undefined;
    const updated: DbMediaJobRow = {
      ...current,
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.stageLabel !== undefined ? { stage_label: patch.stageLabel } : {}),
      ...(patch.progress !== undefined ? { progress: patch.progress } : {}),
      ...(patch.mediaKey !== undefined ? { media_key: patch.mediaKey } : {}),
      ...(patch.audioKey !== undefined ? { audio_key: patch.audioKey } : {}),
      ...(patch.thumbnailKey !== undefined ? { thumbnail_key: patch.thumbnailKey } : {}),
      ...(patch.durationSeconds !== undefined ? { duration_seconds: patch.durationSeconds } : {}),
      ...(patch.originalBytes !== undefined ? { original_bytes: patch.originalBytes } : {}),
      ...(patch.compressedBytes !== undefined ? { compressed_bytes: patch.compressedBytes } : {}),
      ...(patch.errorMessage !== undefined ? { error_message: patch.errorMessage } : {}),
      updated_at: new Date(),
    };
    store.jobs.set(id, updated);
    return toMediaJobRecord(updated, buildLibraryItem);
  }

  const res = await pool.query(
    `UPDATE koinonia_media_jobs SET
      status = COALESCE($2, status),
      stage_label = COALESCE($3, stage_label),
      progress = COALESCE($4, progress),
      media_key = COALESCE($5, media_key),
      audio_key = COALESCE($6, audio_key),
      thumbnail_key = COALESCE($7, thumbnail_key),
      duration_seconds = COALESCE($8, duration_seconds),
      original_bytes = COALESCE($9, original_bytes),
      compressed_bytes = COALESCE($10, compressed_bytes),
      error_message = COALESCE($11, error_message),
      updated_at = now()
    WHERE id = $1
    RETURNING ${SELECT_JOB_COLUMNS}`,
    [
      id,
      patch.status ?? null,
      patch.stageLabel ?? null,
      patch.progress ?? null,
      patch.mediaKey === undefined ? null : patch.mediaKey,
      patch.audioKey === undefined ? null : patch.audioKey,
      patch.thumbnailKey === undefined ? null : patch.thumbnailKey,
      patch.durationSeconds ?? null,
      patch.originalBytes ?? null,
      patch.compressedBytes ?? null,
      patch.errorMessage === undefined ? null : patch.errorMessage,
    ],
  );
  const row = res.rows[0] as DbMediaJobRow | undefined;
  return row ? toMediaJobRecord(row, buildLibraryItem) : undefined;
}

export async function findMediaJob(
  pool: Database | null | undefined,
  storage: R2Storage | null,
  id: string,
  buildLibraryItem?: (obj: { key: string; size: number; modifiedAt?: string }) => MediaJobItemSummary | undefined,
): Promise<MediaJobRecord | undefined> {
  if (!hasQueryPool(pool)) {
    const row = memoryStore(storage).jobs.get(id);
    return row ? toMediaJobRecord(row, buildLibraryItem) : undefined;
  }
  const res = await pool.query(
    `SELECT ${SELECT_JOB_COLUMNS} FROM koinonia_media_jobs WHERE id = $1`,
    [id],
    { retryRead: true },
  );
  const row = res.rows[0] as DbMediaJobRow | undefined;
  return row ? toMediaJobRecord(row, buildLibraryItem) : undefined;
}

export async function listMediaJobs(
  pool: Database | null | undefined,
  storage: R2Storage | null,
  buildLibraryItem?: (obj: { key: string; size: number; modifiedAt?: string }) => MediaJobItemSummary | undefined,
): Promise<MediaJobRecord[]> {
  if (!hasQueryPool(pool)) {
    return [...memoryStore(storage).jobs.values()]
      .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
      .slice(0, 30)
      .map(row => toMediaJobRecord(row, buildLibraryItem));
  }
  const res = await pool.query(
    `SELECT ${SELECT_JOB_COLUMNS}
     FROM koinonia_media_jobs
     WHERE created_at >= now() - interval '24 hours' OR status NOT IN ('completed', 'failed')
     ORDER BY created_at DESC
     LIMIT 30`,
    [],
    { retryRead: true },
  );
  return (res.rows as DbMediaJobRow[]).map(row => toMediaJobRecord(row, buildLibraryItem));
}

export async function attachJobToBreakfast(
  pool: Database | null | undefined,
  storage: R2Storage | null,
  jobId: string,
  breakfastId: string,
): Promise<void> {
  if (!hasQueryPool(pool)) {
    const store = memoryStore(storage);
    let set = store.links.get(jobId);
    if (!set) {
      set = new Set();
      store.links.set(jobId, set);
    }
    set.add(breakfastId);
    return;
  }
  await pool.query(
    `DELETE FROM koinonia_media_job_breakfasts WHERE breakfast_id = $1 AND job_id <> $2`,
    [breakfastId, jobId],
  );
  await pool.query(
    `INSERT INTO koinonia_media_job_breakfasts (job_id, breakfast_id)
     VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [jobId, breakfastId],
  );
}

export async function detachJobsForBreakfast(
  pool: Database | null | undefined,
  storage: R2Storage | null,
  breakfastId: string,
): Promise<void> {
  if (!hasQueryPool(pool)) {
    for (const set of memoryStore(storage).links.values()) {
      set.delete(breakfastId);
    }
    return;
  }
  await pool.query(
    'DELETE FROM koinonia_media_job_breakfasts WHERE breakfast_id = $1',
    [breakfastId],
  ).catch(() => {});
}

export async function listPendingJobsForBreakfasts(
  pool: Database | null | undefined,
  storage: R2Storage | null,
  breakfastIds: string[],
  buildLibraryItem?: (obj: { key: string; size: number; modifiedAt?: string }) => MediaJobItemSummary | undefined,
): Promise<Map<string, MediaJobRecord>> {
  const result = new Map<string, MediaJobRecord>();
  if (!breakfastIds.length) return result;
  if (!hasQueryPool(pool)) {
    const store = memoryStore(storage);
    for (const [jobId, linked] of store.links.entries()) {
      const row = store.jobs.get(jobId);
      if (!row || row.status === 'completed') continue;
      for (const bid of linked) {
        if (breakfastIds.includes(bid)) result.set(bid, toMediaJobRecord(row, buildLibraryItem));
      }
    }
    return result;
  }
  try {
    const res = await pool.query(
      `SELECT mjb.breakfast_id, ${SELECT_JOB_COLUMNS.split(',').map(col => `j.${col.trim()}`).join(', ')}
       FROM koinonia_media_job_breakfasts mjb
       JOIN koinonia_media_jobs j ON j.id = mjb.job_id
       WHERE mjb.breakfast_id = ANY($1::text[]) AND j.status <> 'completed'`,
      [breakfastIds],
      { retryRead: true },
    );
    for (const row of res.rows as (DbMediaJobRow & { breakfast_id: string })[]) {
      result.set(row.breakfast_id, toMediaJobRecord(row, buildLibraryItem));
    }
    return result;
  } catch (error) {
    if ((error as { code?: string })?.code === '42P01') return result;
    throw error;
  }
}

/**
 * Attaches the finished video/audio/thumbnail keys to any Breakfasts waiting on this job,
 * then runs due scheduled promotions in case a Breakfast's publish time passed while FFmpeg ran.
 */
export async function finalizeJobAttachments(
  pool: Database | null | undefined,
  storage: R2Storage | null,
  job: MediaJobRecord,
): Promise<string[]> {
  if (!hasQueryPool(pool) || !job.mediaKey) return [];
  const linkedRes = await pool.query(
    'SELECT breakfast_id FROM koinonia_media_job_breakfasts WHERE job_id = $1',
    [job.id],
    { retryRead: true },
  );
  const breakfastIds = (linkedRes.rows as { breakfast_id: string }[]).map(r => r.breakfast_id);
  if (!breakfastIds.length) return [];

  for (const breakfastId of breakfastIds) {
    await pool.query(
      `UPDATE koinonia_breakfasts SET
        video_key = $2,
        audio_key = $3,
        thumbnail_key = $4,
        duration_seconds = CASE WHEN $5 > 0 THEN $5 ELSE duration_seconds END,
        video_size_bytes = $6,
        video_original_bytes = $7,
        updated_at = now()
      WHERE id = $1`,
      [
        breakfastId,
        job.mediaKey,
        job.audioKey ?? null,
        job.thumbnailKey ?? null,
        job.durationSeconds,
        job.compressedBytes,
        job.originalBytes,
      ],
    );
  }
  await pool.query('DELETE FROM koinonia_media_job_breakfasts WHERE job_id = $1', [job.id]);
  await promoteDueScheduledBreakfasts(pool);
  notifyBreakfastScheduleChanged();
  return breakfastIds;
}
