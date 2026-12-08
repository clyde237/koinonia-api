import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import type { Admin } from '../src/admin.js';
import type { DbBreakfastRow } from '../src/breakfasts-repository.js';
import type { R2Storage } from '../src/r2.js';

function createAsyncMediaFixture() {
  const rows = new Map<string, DbBreakfastRow>();
  const jobs = new Map<string, Record<string, unknown>>();
  const links = new Map<string, Set<string>>();
  const r2Objects = new Map<string, { bytes: Buffer; contentType: string; metadata?: Record<string, string> }>();

  const pool = {
    async query(sql: string, params: unknown[] = []) {
      const n = sql.replace(/\s+/g, ' ').trim();

      if (n.startsWith('SELECT id AS user_id, email, name, role')) {
        const admin: Admin = {
          user_id: 'admin-1', email: 'admin@example.invalid', name: 'Admin',
          role: 'administrator', must_change_password: false, active: true,
        };
        return { rows: [admin], rowCount: 1 };
      }

      if (n.startsWith('INSERT INTO koinonia_media_jobs')) {
        const [id, kind, filename, status, stage_label, progress, original_bytes, created_by] = params as [
          string, string, string, string, string, number, number, string | null,
        ];
        const row = {
          id, kind, filename, status, stage_label, progress,
          media_key: null, audio_key: null, thumbnail_key: null,
          duration_seconds: 0, original_bytes, compressed_bytes: 0,
          error_message: null, created_by,
          created_at: new Date(), updated_at: new Date(),
        };
        jobs.set(id, row);
        return { rows: [row], rowCount: 1 };
      }

      if (n.startsWith('UPDATE koinonia_media_jobs SET')) {
        const [id, status, stage_label, progress, media_key, audio_key, thumbnail_key, duration_seconds, original_bytes, compressed_bytes, error_message] = params;
        const cur = jobs.get(String(id));
        if (!cur) return { rows: [], rowCount: 0 };
        const updated = {
          ...cur,
          ...(status !== null ? { status } : {}),
          ...(stage_label !== null ? { stage_label } : {}),
          ...(progress !== null ? { progress } : {}),
          ...(media_key !== null ? { media_key } : {}),
          ...(audio_key !== null ? { audio_key } : {}),
          ...(thumbnail_key !== null ? { thumbnail_key } : {}),
          ...(duration_seconds !== null ? { duration_seconds } : {}),
          ...(original_bytes !== null ? { original_bytes } : {}),
          ...(compressed_bytes !== null ? { compressed_bytes } : {}),
          ...(error_message !== null ? { error_message } : {}),
          updated_at: new Date(),
        };
        jobs.set(String(id), updated);
        return { rows: [updated], rowCount: 1 };
      }

      if (n.includes('FROM koinonia_media_jobs WHERE id = $1')) {
        const row = jobs.get(String(params[0]));
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }

      if (n.includes('FROM koinonia_media_jobs WHERE created_at')) {
        return { rows: [...jobs.values()], rowCount: jobs.size };
      }

      if (n.startsWith('DELETE FROM koinonia_media_job_breakfasts WHERE breakfast_id = $1')) {
        for (const set of links.values()) set.delete(String(params[0]));
        return { rows: [], rowCount: 1 };
      }

      if (n.startsWith('DELETE FROM koinonia_media_job_breakfasts WHERE job_id = $1')) {
        links.delete(String(params[0]));
        return { rows: [], rowCount: 1 };
      }

      if (n.startsWith('INSERT INTO koinonia_media_job_breakfasts')) {
        const [jobId, breakfastId] = params as [string, string];
        let set = links.get(jobId);
        if (!set) { set = new Set(); links.set(jobId, set); }
        set.add(breakfastId);
        return { rows: [], rowCount: 1 };
      }

      if (n.startsWith('SELECT breakfast_id FROM koinonia_media_job_breakfasts WHERE job_id = $1')) {
        const linked = [...(links.get(String(params[0])) ?? [])].map(breakfast_id => ({ breakfast_id }));
        return { rows: linked, rowCount: linked.length };
      }

      if (n.includes('FROM koinonia_media_job_breakfasts mjb JOIN koinonia_media_jobs j')) {
        const requested = new Set(params[0] as string[]);
        const out: Record<string, unknown>[] = [];
        for (const [jobId, set] of links.entries()) {
          const job = jobs.get(jobId);
          if (!job || job.status === 'completed') continue;
          for (const bid of set) {
            if (requested.has(bid)) out.push({ ...job, breakfast_id: bid });
          }
        }
        return { rows: out, rowCount: out.length };
      }

      if (n.startsWith('UPDATE koinonia_breakfasts SET video_key = $2')) {
        const [breakfastId, video_key, audio_key, thumbnail_key, duration_seconds, video_size_bytes, video_original_bytes] = params as [
          string, string, string | null, string | null, number, number, number,
        ];
        const cur = rows.get(breakfastId);
        if (!cur) return { rows: [], rowCount: 0 };
        rows.set(breakfastId, {
          ...cur,
          video_key, audio_key, thumbnail_key,
          duration_seconds: duration_seconds > 0 ? duration_seconds : cur.duration_seconds,
          video_size_bytes, video_original_bytes,
          updated_at: new Date(),
        });
        return { rows: [], rowCount: 1 };
      }

      if (n.includes('FROM koinonia_breakfasts WHERE id = $1')) {
        const row = rows.get(String(params[0]));
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }

      if (n.includes('FROM koinonia_breakfasts')) {
        return { rows: [...rows.values()], rowCount: rows.size };
      }

      if (n.startsWith("UPDATE koinonia_breakfasts SET status = 'published'")) {
        const promoted: DbBreakfastRow[] = [];
        for (const [id, row] of rows.entries()) {
          if (row.status !== 'scheduled' || !row.published_on) continue;
          let blocked = false;
          for (const [jobId, set] of links.entries()) {
            if (set.has(id) && jobs.get(jobId)?.status !== 'completed') blocked = true;
          }
          if (blocked) continue;
          const updated: DbBreakfastRow = { ...row, status: 'published', updated_at: new Date() };
          rows.set(id, updated);
          promoted.push(updated);
        }
        return { rows: promoted, rowCount: promoted.length };
      }

      if (n.startsWith('INSERT INTO koinonia_breakfasts') || n.startsWith('UPDATE koinonia_breakfasts SET title')) {
        const [
          id, title, summary, body, prayer, author, scripture_ref, scripture_text, tags,
          format, status, published_on, publish_time, duration_seconds, actor,
          video_key, audio_key, pdf_key, thumbnail_key, cover_key, video_size_bytes, video_original_bytes,
        ] = params as [
          string, string, string, string, string, string, string, string, string[],
          DbBreakfastRow['format'], DbBreakfastRow['status'], string | null, string, number, string,
          string | null, string | null, string | null, string | null, string | null, number, number,
        ];
        const row: DbBreakfastRow = {
          id, title, summary, body, prayer, author, scripture_ref, scripture_text, tags,
          format, status, published_on, publish_time, duration_seconds,
          video_key, audio_key, pdf_key, thumbnail_key, cover_key, video_size_bytes, video_original_bytes,
          created_by: actor, updated_by: actor, created_at: new Date(), updated_at: new Date(),
        };
        rows.set(id, row);
        return { rows: [row], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 };
    },
  };

  const r2 = {
    bucket: 'private-media-bucket',
    async uploadFile(key: string, filePath: string, contentType: string, metadata?: Record<string, string>) {
      const bytes = await readFile(filePath);
      r2Objects.set(key, { bytes, contentType, metadata });
      return { key, size: bytes.length };
    },
    async uploadBuffer(key: string, body: Buffer | Uint8Array, contentType: string) {
      const bytes = Buffer.from(body);
      r2Objects.set(key, { bytes, contentType });
      return { key, size: bytes.length };
    },
    async exists(key: string) { return r2Objects.has(key); },
    async headObject(key: string) {
      const obj = r2Objects.get(key);
      return obj ? { size: obj.bytes.length, contentType: obj.contentType, metadata: obj.metadata, etag: `etag-${key}` } : null;
    },
    async deleteKeys(keys: (string | null | undefined)[]) {
      for (const k of keys) if (k) r2Objects.delete(k);
    },
    async listObjects() {
      return {
        items: [...r2Objects.entries()].map(([key, val]) => ({ key, size: val.bytes.length })),
        nextCursor: undefined,
      };
    },
    async getSignedMediaUrl(key: string) {
      return `https://storage.example.invalid/${encodeURIComponent(key)}`;
    },
    async getUsageStats() {
      return { configured: true, bucket: 'private-media-bucket', totalBytes: 100, objectCount: r2Objects.size, quotaBytes: 1024 };
    },
  } as unknown as R2Storage;

  const app = createApp({
    config: {
      NODE_ENV: 'production',
      API_URL: 'https://api.example.invalid',
      CORS_ORIGINS: 'http://localhost:5173',
      origins: ['http://localhost:5173'],
      DATA_DIR: '/tmp',
    } as never,
    pool: pool as never,
    verifyIdentity: async () => 'mobile-1',
    r2,
    adminAuth: {
      api: { getSession: async () => ({ user: { id: 'admin-1' } }) },
      handler: async () => new Response('ok'),
    } as never,
  });

  return { app, rows, jobs, r2Objects };
}

test('async video job allows scheduling a Breakfast immediately and attaches compressed media automatically upon completion', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'koinonia-async-job-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const clipPath = join(dir, 'sample.mp4');
  execFileSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=teal:size=640x360:duration=2:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-c:v', 'libx264', '-preset', 'ultrafast',
    '-c:a', 'aac',
    clipPath,
  ], { stdio: 'inherit' });
  const clipBytes = await readFile(clipPath);

  const { app, rows, r2Objects } = createAsyncMediaFixture();
  const origin = 'http://localhost:5173';

  // 1. Storage endpoint hides internal bucket name
  const storageStats = await (await app.request('/api/admin/breakfasts/storage', { headers: { Origin: origin } })).json() as Record<string, unknown>;
  assert.equal(storageStats.configured, true);
  assert.equal(Object.hasOwn(storageStats, 'bucket'), false);

  // 2. Reserve job BEFORE bytes finish uploading -> enables immediate Breakfast scheduling
  const reserveRes = await app.request('/api/admin/media/jobs', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename: 'matin.mp4', kind: 'video', originalBytes: clipBytes.length }),
  });
  assert.equal(reserveRes.status, 201);
  const { job: reservedJob } = await reserveRes.json() as { job: { id: string; status: string } };
  assert.equal(reservedJob.status, 'queued');

  // 3. Schedule a Breakfast pointing to the queued videoJobId
  const scheduleRes = await app.request('/api/admin/breakfasts', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'Méditation programmée en arrière-plan',
      text: 'Texte complet.',
      format: 'both',
      status: 'scheduled',
      publishedOn: '2099-06-01',
      publishTime: '06:00',
      videoJobId: reservedJob.id,
    }),
  });
  assert.equal(scheduleRes.status, 201);
  const scheduledBody = await scheduleRes.json() as { item: { id: string; pendingVideoJob?: { id: string; status: string } } };
  assert.equal(scheduledBody.item.pendingVideoJob?.id, reservedJob.id);

  // Publishing immediately while job is unfinished is rejected cleanly
  const immediatePublish = await app.request('/api/admin/breakfasts', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'Publication directe bloquée',
      format: 'video',
      status: 'published',
      videoJobId: reservedJob.id,
    }),
  });
  assert.equal(immediatePublish.status, 400);

  // 4. Upload video async -> returns 202 immediately, then compresses & attaches to Breakfast
  const uploadRes = await app.request(`/api/admin/media?async=1&kind=video&filename=matin.mp4&jobId=${reservedJob.id}`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/octet-stream', 'Content-Length': String(clipBytes.length) },
    body: new Uint8Array(clipBytes),
  });
  assert.equal(uploadRes.status, 202);

  let finalJob: { status: string; mediaKey?: string; audioKey?: string; thumbnailKey?: string } | undefined;
  for (let i = 0; i < 60; i++) {
    const poll = await (await app.request(`/api/admin/media/jobs/${reservedJob.id}`, { headers: { Origin: origin } })).json() as {
      job: { status: string; mediaKey?: string; audioKey?: string; thumbnailKey?: string };
    };
    finalJob = poll.job;
    if (finalJob.status === 'completed' || finalJob.status === 'failed') break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }

  assert.equal(finalJob?.status, 'completed');
  assert.ok(finalJob?.mediaKey && r2Objects.has(finalJob.mediaKey));
  assert.ok(finalJob?.audioKey && r2Objects.has(finalJob.audioKey));
  assert.ok(finalJob?.thumbnailKey && r2Objects.has(finalJob.thumbnailKey));

  const updatedRow = rows.get(scheduledBody.item.id);
  assert.equal(updatedRow?.video_key, finalJob?.mediaKey);
  assert.equal(updatedRow?.audio_key, finalJob?.audioKey);
  assert.equal(updatedRow?.thumbnail_key, finalJob?.thumbnailKey);
});

test('failing a reserved job rejects Breakfast binding with a clear error', async () => {
  const { app } = createAsyncMediaFixture();
  const origin = 'http://localhost:5173';

  const reserveRes = await app.request('/api/admin/media/jobs', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename: 'broken.mp4', kind: 'video', originalBytes: 1000 }),
  });
  const { job } = await reserveRes.json() as { job: { id: string } };

  const failRes = await app.request(`/api/admin/media/jobs/${job.id}/fail`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'Connexion coupée.' }),
  });
  assert.equal(failRes.status, 200);

  const attachRes = await app.request('/api/admin/breakfasts', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'Test erreur vidéo',
      format: 'video',
      status: 'scheduled',
      publishedOn: '2099-06-01',
      publishTime: '06:00',
      videoJobId: job.id,
    }),
  });
  assert.equal(attachRes.status, 400);
});
