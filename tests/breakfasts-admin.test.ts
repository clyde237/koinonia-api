import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import type { DbBreakfastRow } from '../src/breakfasts-repository.js';
import type { R2Storage } from '../src/r2.js';
import { compressBreakfastVideo, probeVideo } from '../src/video-compression.js';

function createMemoryFixture(role: 'administrator' | 'breakfast_editor' = 'administrator') {
  const rows = new Map<string, DbBreakfastRow>();
  const r2Objects = new Map<string, { bytes: Buffer; contentType: string; metadata?: Record<string, string> }>();
  const deletedKeys: string[] = [];
  const downloadedKeys: string[] = [];

  const admin = {
    user_id: 'admin-1',
    email: 'admin@example.invalid',
    name: 'Pasteur Test',
    role,
    active: true,
    must_change_password: false,
  };

  const pool = {
    async query(sql: string, params: unknown[] = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('SELECT id AS user_id, email, name, role')) {
        return { rows: [admin], rowCount: 1 };
      }
      if (normalized.startsWith('SELECT id, title, summary')) {
        if (normalized.includes('WHERE id = $1')) {
          const row = rows.get(String(params[0]));
          return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
        }
        if (normalized.includes("WHERE status = 'scheduled'")) {
          const list = [...rows.values()].filter(row => row.status === 'scheduled' && row.published_on);
          return { rows: list, rowCount: list.length };
        }
        return { rows: [...rows.values()], rowCount: rows.size };
      }
      if (normalized.startsWith("UPDATE koinonia_breakfasts SET status = 'published'")) {
        const promoted: DbBreakfastRow[] = [];
        const now = Date.now();
        for (const [id, row] of rows.entries()) {
          if (row.status !== 'scheduled' || !row.published_on) continue;
          const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(row.publish_time) ? row.publish_time : '06:00';
          const dueMs = Date.parse(`${String(row.published_on).slice(0, 10)}T${time}:00+01:00`);
          if (Number.isFinite(dueMs) && dueMs <= now) {
            const updated: DbBreakfastRow = { ...row, status: 'published', updated_at: new Date() };
            rows.set(id, updated);
            promoted.push(updated);
          }
        }
        return { rows: promoted, rowCount: promoted.length };
      }
      if (normalized.startsWith('INSERT INTO koinonia_breakfasts') || normalized.startsWith('UPDATE koinonia_breakfasts SET title')) {
        const [
          id, title, summary, body, prayer, author, scripture_ref, scripture_text, tags,
          format, status, published_on, publish_time, duration_seconds, actor,
          video_key, audio_key, pdf_key, thumbnail_key, cover_key, video_size_bytes, video_original_bytes,
        ] = params as [
          string, string, string, string, string, string, string, string, string[],
          DbBreakfastRow['format'], DbBreakfastRow['status'], string | null, string, number, string,
          string | null, string | null, string | null, string | null, string | null, number, number,
        ];
        const now = new Date();
        const current = rows.get(id);
        const row: DbBreakfastRow = {
          id, title, summary, body, prayer, author, scripture_ref, scripture_text, tags,
          format, status, published_on, publish_time, duration_seconds,
          video_key, audio_key, pdf_key, thumbnail_key, cover_key, video_size_bytes, video_original_bytes,
          created_by: current?.created_by ?? actor, updated_by: actor, created_at: current?.created_at ?? now, updated_at: now,
        };
        rows.set(id, row);
        return { rows: [row], rowCount: 1 };
      }
      if (normalized.startsWith('DELETE FROM koinonia_breakfasts WHERE id = $1')) {
        const existed = rows.delete(String(params[0]));
        return { rows: [], rowCount: existed ? 1 : 0 };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Parameters<typeof createApp>[0]['pool'];

  const r2: R2Storage = {
    bucket: 'koinonia-r2-test',
    async uploadFile(key, filePath, contentType, metadata) {
      const bytes = await readFile(filePath);
      r2Objects.set(key, { bytes, contentType, metadata });
      return { key, size: bytes.length };
    },
    async uploadBuffer(key, body, contentType) {
      const bytes = Buffer.from(body);
      r2Objects.set(key, { bytes, contentType });
      return { key, size: bytes.length };
    },
    async exists(key) {
      return r2Objects.has(key);
    },
    async headObject(key) {
      const obj = r2Objects.get(key);
      return obj ? { size: obj.bytes.length, contentType: obj.contentType, metadata: obj.metadata } : null;
    },
    async deleteKeys(keys) {
      for (const k of keys) {
        if (k) {
          r2Objects.delete(k);
          deletedKeys.push(k);
        }
      }
    },
    async getSignedMediaUrl(key, options) {
      return `https://koinonia-r2-test.r2.cloudflarestorage.com/${key}?attachment=${options?.attachment ? '1' : '0'}`;
    },
    async readText() {
      return undefined;
    },
    async listObjects(cursor) {
      const items = [...r2Objects].map(([key, object]) => ({ key, size: object.bytes.length }));
      return cursor ? { items: items.slice(2), nextCursor: undefined }
        : { items: items.slice(0, 2), nextCursor: items.length > 2 ? 'next' : undefined };
    },
    async downloadFile(key, path) {
      downloadedKeys.push(key);
      await writeFile(path, r2Objects.get(key)!.bytes);
    },
    async getUsageStats() {
      let totalBytes = 0;
      for (const obj of r2Objects.values()) totalBytes += obj.bytes.length;
      return {
        configured: true,
        bucket: 'koinonia-r2-test',
        totalBytes,
        objectCount: r2Objects.size,
        quotaBytes: 10 * 1024 * 1024 * 1024,
      };
    },
  };

  const auth = {
    api: {
      async getSession({ headers }: { headers: Headers }) {
        return headers.has('Authorization') ? null : { user: { id: admin.user_id } };
      },
    },
    async handler() { return Response.json({ status: true }); },
  } as unknown as NonNullable<Parameters<typeof createApp>[0]['adminAuth']>;

  const config = {
    origins: ['http://localhost:5173', 'http://localhost:8081'],
    API_URL: 'http://localhost:3000',
    NODE_ENV: 'test',
    DATA_DIR: '/tmp',
  } as unknown as Parameters<typeof createApp>[0]['config'];

  const app = createApp({
    config,
    pool,
    r2,
    adminAuth: auth,
    verifyIdentity: async () => 'mobile-user',
  });

  return { app, rows, r2Objects, deletedKeys, downloadedKeys };
}

test('video compression downscales 1080p high-bitrate video to 720p H.264 + extracts audio & thumbnail', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'koinonia-ffmpeg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const rawVideo = join(dir, 'raw-1080p.mp4');
  // Génère une vidéo test 1080p avec beaucoup de bruit visuel (bitrate élevé) + piste audio sinusoïdale
  execFileSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=duration=4:size=1920x1080:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '10',
    '-c:a', 'aac', '-b:a', '192k',
    rawVideo,
  ], { stdio: 'inherit' });

  const outDir = join(dir, 'compressed');
  const result = await compressBreakfastVideo(rawVideo, outDir);

  assert.equal(result.durationSeconds, 4);
  assert.ok(result.compressedBytes > 0);
  assert.ok(result.compressedBytes < result.originalBytes, `Expected ${result.compressedBytes} < ${result.originalBytes}`);
  assert.ok(result.savedPercent >= 30, `Expected significant savings, got ${result.savedPercent}%`);
  assert.ok(result.audioPath, 'MP3 audio track should be extracted');
  assert.ok(result.thumbnailPath, 'Thumbnail JPG should be extracted');

  const probed = await probeVideo(result.videoPath);
  assert.equal(probed.width, 1280);
  assert.equal(probed.height, 720);
  assert.equal(probed.hasAudio, true);
});

test('video compression fast-remuxes already optimized 720p H.264/AAC video without full re-encoding', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'koinonia-ffmpeg-fast-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const optimizedVideo = join(dir, 'already-720p.mp4');
  execFileSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=blue:size=1280x720:duration=4:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
    '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '500k', '-maxrate', '600k', '-bufsize', '1200k',
    '-c:a', 'aac', '-b:a', '96k',
    optimizedVideo,
  ], { stdio: 'inherit' });

  const outDir = join(dir, 'remuxed');
  const result = await compressBreakfastVideo(optimizedVideo, outDir);

  assert.equal(result.usedOriginalRemux, true);
  assert.equal(result.durationSeconds, 4);
  assert.ok(result.audioPath, 'MP3 audio track should still be extracted');
  assert.ok(result.thumbnailPath, 'Thumbnail JPG should still be extracted');
});

test('Admin publishes a Breakfast with a shared video and deletion preserves it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'koinonia-admin-crud-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const { app, rows, r2Objects, deletedKeys, downloadedKeys } = createMemoryFixture('administrator');
  const jsonHeaders = { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' };

  // 0. Base Neon vide -> aucun Breakfast de démonstration n'est exposé sur mobile
  const emptyList = await (await app.request('/api/breakfasts')).json();
  assert.deepEqual(emptyList, []);
  assert.equal((await app.request('/api/breakfasts/today')).status, 404);

  // 1. Créer un Breakfast texte en brouillon (non visible sur mobile)
  const createTextRes = await app.request('/api/admin/breakfasts', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      title: 'La fidélité de Dieu',
      summary: 'Résumé court',
      text: 'Dieu demeure fidèle en toute saison.',
      prayer: 'Merci Seigneur pour ta fidélité.',
      author: 'Pasteur Jean',
      scriptureRef: 'Lamentations 3.22-23',
      tags: ['Fidélité', 'Espérance'],
      format: 'text',
      status: 'draft',
      publishedOn: '2026-12-01',
      publishTime: '06:00',
    }),
  });
  assert.equal(createTextRes.status, 201);
  const createdText = await createTextRes.json();
  assert.equal(createdText.item.title, 'La fidélité de Dieu');
  assert.equal(createdText.item.status, 'draft');
  assert.equal(rows.size, 1);

  // Vérifie que le brouillon n'apparaît PAS sur l'API publique mobile
  assert.equal((await app.request(`/api/breakfasts/${createdText.item.id}`)).status, 404);

  // 2. Publier et modifier le Breakfast texte -> apparaît sur mobile + PDF généré
  const updateTextRes = await app.request(`/api/admin/breakfasts/${createdText.item.id}`, {
    method: 'PUT',
    headers: jsonHeaders,
    body: JSON.stringify({
      title: 'La grande fidélité de Dieu',
      status: 'published',
    }),
  });
  assert.equal(updateTextRes.status, 200);
  const updatedText = await updateTextRes.json();
  assert.equal(updatedText.item.title, 'La grande fidélité de Dieu');
  assert.equal(updatedText.item.status, 'published');

  const mobileCatalogue = await (await app.request('/api/breakfasts')).json();
  assert.ok(mobileCatalogue.some((b: { id: string; title: string }) => b.id === createdText.item.id && b.title === 'La grande fidélité de Dieu'));
  const mobilePdf = await app.request(`/api/breakfasts/${createdText.item.id}/download/pdf`);
  assert.equal(mobilePdf.status, 200);
  assert.equal(mobilePdf.headers.get('content-type'), 'application/pdf');

  // 3. Créer un Breakfast vidéo via multipart -> compression FFmpeg + upload R2
  const sampleVideo = join(dir, 'sample.mp4');
  execFileSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc=duration=2:size=640x360:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=500:duration=2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '18',
    '-c:a', 'aac',
    sampleVideo,
  ], { stdio: 'inherit' });
  const videoBytes = await readFile(sampleVideo);
  const form = new FormData();
  form.append('title', 'Marcher dans la lumière');
  form.append('summary', 'Vidéo matinale');
  form.append('text', 'Jésus est la lumière du monde.');
  form.append('format', 'both');
  form.append('status', 'published');
  form.append('publishedOn', '2026-12-02');
  form.append('video', new File([videoBytes], 'sample.mp4', { type: 'video/mp4' }));

  const createVideoRes = await app.request('/api/admin/breakfasts', {
    method: 'POST',
    headers: { Origin: 'http://localhost:5173' },
    body: form,
  });
  assert.equal(createVideoRes.status, 201);
  const createdVideo = await createVideoRes.json();
  assert.ok(createdVideo.compression, 'Compression summary must be returned');
  assert.equal(createdVideo.compression.storage, 'r2');
  assert.equal(createdVideo.item.hasVideo, true);
  assert.equal(createdVideo.item.hasAudio, true);
  assert.equal(createdVideo.item.hasThumbnail, true);

  // Vérifie que les fichiers compressés sont bien sur R2
  const videoId = createdVideo.item.id;
  const key = rows.get(videoId)!.video_key!;
  assert.match(key, /^library\/video\//);
  assert.ok(r2Objects.has(key));
  assert.ok(r2Objects.has(rows.get(videoId)!.audio_key!));
  assert.ok(r2Objects.has(rows.get(videoId)!.thumbnail_key!));
  const reuse = await app.request('/api/admin/breakfasts', {
    method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ title: 'Deuxième Breakfast', format: 'video', status: 'published', media: { video: key } }),
  });
  assert.equal(reuse.status, 201);
  const reused = await reuse.json();
  assert.equal(rows.get(reused.item.id)?.video_key, key);
  assert.equal(r2Objects.size, 3);

  // Vérifie la redirection R2 signée pour la lecture & le HEAD R2 pour le téléchargement mobile
  const headMediaRes = await app.request(`/api/breakfasts/${videoId}/media/video`, { method: 'HEAD' });
  assert.equal(headMediaRes.status, 200);
  assert.equal(headMediaRes.headers.get('content-type'), 'video/mp4');
  const mediaRes = await app.request(`/api/breakfasts/${videoId}/media/video`);
  assert.equal(mediaRes.status, 302);
  assert.match(mediaRes.headers.get('location') ?? '', /r2\.cloudflarestorage\.com/);

  // Vérifie les statistiques de quota R2 (10 Go)
  const storageRes = await (await app.request('/api/admin/breakfasts/storage', { headers: { Origin: 'http://localhost:5173' } })).json();
  assert.equal(storageRes.configured, true);
  assert.equal(storageRes.quotaBytes, 10 * 1024 * 1024 * 1024);
  assert.ok(storageRes.totalBytes > 0);

  // 4. Supprimer le Breakfast vidéo préserve les objets Cloudflare R2 partagés
  const deleteRes = await app.request(`/api/admin/breakfasts/${videoId}`, {
    method: 'DELETE',
    headers: { Origin: 'http://localhost:5173' },
  });
  assert.equal(deleteRes.status, 200);
  assert.ok(!rows.has(videoId));
  assert.ok(r2Objects.has(key));
  assert.deepEqual(deletedKeys, []);
  assert.equal((await app.request('/api/breakfasts/' + reused.item.id + '/media/video')).status, 302);
  assert.equal((await app.request(`/api/breakfasts/${videoId}`)).status, 404);

  const legacyKey = 'archives/video-deja-compressee.mp4';
  r2Objects.set(legacyKey, { bytes: videoBytes, contentType: 'video/mp4' });
  const existing = rows.get(reused.item.id)!;
  rows.set(existing.id, { ...existing, video_key: legacyKey, thumbnail_key: null });
  const detail = await (await app.request('/api/breakfasts/' + existing.id)).json();
  const thumbnails = await Promise.all([app.request(detail.thumbnailUrl), app.request(detail.thumbnailUrl)]);
  assert.deepEqual(thumbnails.map(response => response.status), [302, 302]);
  assert.equal(thumbnails[0].headers.get('location'), thumbnails[1].headers.get('location'));
  assert.deepEqual(downloadedKeys, [legacyKey]);
  const frame = [...r2Objects].find(([name]) => name.startsWith('library/previews/'))?.[1];
  assert.equal(frame?.contentType, 'image/jpeg');
  assert.equal(frame?.bytes.subarray(0, 3).toString('hex'), 'ffd8ff');
  assert.deepEqual(r2Objects.get(legacyKey)?.bytes, videoBytes);
});

test('breakfast_editor can publish and delete Breakfasts', async () => {
  const { app, rows } = createMemoryFixture('breakfast_editor');
  const headers = { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' };

  const published = await app.request('/api/admin/breakfasts', {
    method: 'POST',
    headers,
    body: JSON.stringify({ title: 'Essai publication', format: 'text', status: 'published' }),
  });
  assert.equal(published.status, 201);
  const { item } = await published.json();
  assert.equal(rows.get(item.id)?.status, 'published');
  assert.equal((await app.request('/api/admin/breakfasts/' + item.id, { method: 'DELETE', headers })).status, 200);
  assert.equal(rows.has(item.id), false);
});

test('The media catalogue lists existing R2 media and stores library references without copying objects', async () => {
  const { app, r2Objects, rows } = createMemoryFixture();
  const videoKey = 'breakfasts/dieu-parle/video.mp4';
  r2Objects.set(videoKey, { bytes: Buffer.from('compressed'), contentType: 'video/mp4', metadata: { duration: '120' } });
  r2Objects.set('breakfasts/dieu-parle/thumbnail.jpg', { bytes: Buffer.from('poster'), contentType: 'image/jpeg' });
  const pdfKey = 'documents/lecture.pdf';
  r2Objects.set(pdfKey, { bytes: Buffer.from('%PDF-1.7'), contentType: 'application/pdf' });

  const list = await (await app.request('/api/admin/media')).json();
  assert.deepEqual(list.items.map((item: { name: string }) => item.name), ['dieu parle.mp4']);
  assert.equal(list.nextCursor, 'next');
  const next = await (await app.request('/api/admin/media?cursor=next')).json();
  assert.deepEqual(next.items.map((item: { kind: string }) => item.kind), ['pdf']);
  assert.equal((await app.request('/api/admin/media', { headers: { Authorization: 'Bearer mobile-token' } })).status, 401);

  const route = '/api/admin/media?' + new URLSearchParams({ filename: 'Édition du jour.jpg', kind: 'image' });
  const headers = { Origin: 'http://localhost:5173', 'Content-Type': 'application/octet-stream' };
  assert.equal((await app.request(route, { method: 'POST', headers, body: 'bad image' })).status, 400);
  assert.equal((await app.request(route, {
    method: 'POST', headers: { ...headers, 'Content-Length': String(26 * 1024 * 1024) }, body: 'test',
  })).status, 413);
  const upload = await app.request(route, { method: 'POST', headers, body: new Uint8Array([255, 216, 255, 224]) });
  assert.equal(upload.status, 201, await upload.clone().text());
  const { item: cover } = await upload.json();
  assert.equal(cover.name, 'Édition du jour.jpg');
  assert.equal((await app.request(cover.url)).status, 302);

  const create = await app.request('/api/admin/breakfasts', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Médias sur R2', media: { video: videoKey, cover: cover.key, pdf: pdfKey } }),
  });
  assert.equal(create.status, 201, await create.clone().text());
  const { item } = await create.json();
  assert.equal(rows.get(item.id)?.video_key, videoKey);
  assert.equal(rows.get(item.id)?.cover_key, cover.key);
  assert.equal(rows.get(item.id)?.pdf_key, pdfKey);
  assert.equal(r2Objects.size, 4);
});

test('Scheduled Breakfasts support 1-month+ planning, reject invalid dates, and auto-publish at exact Douala time', async () => {
  const { app, rows } = createMemoryFixture('administrator');
  const headers = { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' };

  // Date calendaire invalide (30 février) -> refusée 400
  const invalidCalRes = await app.request('/api/admin/breakfasts', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: 'Date inexistante',
      format: 'text',
      status: 'scheduled',
      publishedOn: '2026-02-30',
      publishTime: '06:00',
    }),
  });
  assert.equal(invalidCalRes.status, 400);

  // Date passée -> refusée 400
  const pastRes = await app.request('/api/admin/breakfasts', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: 'Date passée',
      format: 'text',
      status: 'scheduled',
      publishedOn: '2020-01-01',
      publishTime: '06:00',
    }),
  });
  assert.equal(pastRes.status, 400);

  // Programmation à +32 jours (au-delà d'un mois) à une heure précise
  const future = new Date(Date.now() + 32 * 24 * 60 * 60 * 1000);
  const futureDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Africa/Douala' }).format(future);
  const schedRes = await app.request('/api/admin/breakfasts', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: 'Méditation dans 32 jours',
      text: 'Un enseignement programmé un mois à l’avance.',
      format: 'text',
      status: 'scheduled',
      publishedOn: futureDate,
      publishTime: '07:30',
    }),
  });
  assert.equal(schedRes.status, 201);
  const { item: scheduledItem } = await schedRes.json();
  assert.equal(scheduledItem.status, 'scheduled');
  assert.equal(scheduledItem.publishedOn, futureDate);
  assert.equal(scheduledItem.publishTime, '07:30');

  // Invisible côté mobile avant l'échéance, mais annonce X-Next-Breakfast-At
  const publicBefore = await app.request('/api/breakfasts');
  assert.deepEqual(await publicBefore.json(), []);
  assert.equal(
    publicBefore.headers.get('x-next-breakfast-at'),
    new Date(`${futureDate}T07:30:00+01:00`).toISOString(),
  );
  assert.equal((await app.request(`/api/breakfasts/${scheduledItem.id}`)).status, 404);

  // Mise à jour partielle sans renvoyer publishedOn préserve la programmation
  const patchRes = await app.request(`/api/admin/breakfasts/${scheduledItem.id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ title: 'Méditation dans 32 jours (corrigée)' }),
  });
  assert.equal(patchRes.status, 200);
  const patched = await patchRes.json();
  assert.equal(patched.item.status, 'scheduled');
  assert.equal(patched.item.publishedOn, futureDate);

  // Simulation d'échéance atteinte (heure de Douala dépassée de 1 min) -> promotion automatique en DB
  const pastMinute = new Date(Date.now() - 60_000);
  const doualaParts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Douala',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(pastMinute);
  const part = (t: string) => doualaParts.find(p => p.type === t)!.value;
  const currentRow = rows.get(scheduledItem.id)!;
  rows.set(scheduledItem.id, {
    ...currentRow,
    published_on: `${part('year')}-${part('month')}-${part('day')}`,
    publish_time: `${part('hour')}:${part('minute')}`,
  });

  // L'API mobile expose désormais la publication et met à jour le statut DB à 'published'
  const mobileAfter = await app.request('/api/breakfasts');
  const mobileItems = await mobileAfter.json();
  assert.equal(mobileItems.length, 1);
  assert.equal(mobileItems[0].id, scheduledItem.id);
  assert.equal(mobileAfter.headers.get('x-next-breakfast-at'), null);

  // L'administration voit aussi le statut automatiquement passé à 'published'
  const adminAfter = await (await app.request('/api/admin/breakfasts')).json();
  assert.equal(adminAfter[0].status, 'published');
  assert.equal(rows.get(scheduledItem.id)?.status, 'published');
});
