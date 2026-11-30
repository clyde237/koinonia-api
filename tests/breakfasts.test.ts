import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { SEED_BREAKFAST_VIDEOS } from '../src/seed-breakfasts.js';
import { generateBreakfastPdfBuffer } from '../src/breakfasts.js';
import { dbRowToBreakfastItem, type DbBreakfastRow } from '../src/breakfasts-repository.js';

function rowFor(id: string, values: Partial<DbBreakfastRow> = {}): DbBreakfastRow {
  return {
    id, title: 'Une méditation publiée', summary: '', body: 'Le texte de la méditation.',
    prayer: '', author: 'Koinonia', scripture_ref: 'Jean 15.4', scripture_text: '',
    tags: [], format: 'both', status: 'published', published_on: '2026-11-21',
    publish_time: '06:00', duration_seconds: 60, video_key: 'breakfasts/' + id + '/video.mp4',
    audio_key: null, pdf_key: null, thumbnail_key: null, cover_key: null, video_size_bytes: 0,
    video_original_bytes: 0, created_by: 'admin', updated_by: 'admin',
    created_at: '2026-11-21T06:00:00Z', updated_at: '2026-11-21T06:00:00Z', ...values,
  };
}

function catalogueDb(rows: DbBreakfastRow[]) {
  return {
    async query(_sql: string, params: string[] = []) {
      return { rows: params.length ? rows.filter(row => row.id === params[0]) : rows };
    },
  } as unknown as Parameters<typeof createApp>[0]['pool'];
}

test('Breakfasts API generates a PDF from the meditation', () => {
  const item = dbRowToBreakfastItem(rowFor('peace'), 'http://localhost:3000');
  const pdf = generateBreakfastPdfBuffer(item).toString('utf8');
  assert.ok(pdf.startsWith('%PDF-1.4'));
  assert.ok(pdf.includes('%%EOF'));
  assert.ok(pdf.includes('/Type /Catalog'));
  assert.ok(pdf.includes('Une meditation publiee'));
});

test('Breakfasts API exposes available media and serves the same bytes for playback and download', async t => {
  const root = await mkdtemp(join(tmpdir(), 'koinonia-breakfasts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'breakfasts', 'peace');
  const video = Buffer.from('0123456789abcdef');
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'video.mp4'), video);
  await writeFile(join(directory, 'audio.mp3'), Buffer.alloc(0));

  const app = createApp({
    config: {
      origins: ['http://localhost:8081'],
      API_URL: 'http://localhost:3000',
      DATA_DIR: root,
      PORT: 3000,
      NODE_ENV: 'test',
    } as Parameters<typeof createApp>[0]['config'],
    pool: catalogueDb([rowFor('peace')]),
    verifyIdentity: async () => 'user_123',
  });

  const list = await app.request('/api/breakfasts');
  assert.equal(list.status, 200);
  const catalogue = await list.json();
  assert.equal(catalogue.length, 1);

  const today = await app.request('/api/breakfasts/today');
  assert.equal(today.status, 200);
  const daily = await today.json();
  assert.equal(daily.id, 'peace');
  assert.equal(daily.videoUrl, 'http://localhost:3000/api/breakfasts/peace/media/video');
  assert.equal(daily.videoUrl, catalogue[0].videoUrl);
  assert.equal(daily.audioUrl, undefined);
  const detail = await (await app.request('/api/breakfasts/peace')).json();
  assert.equal(detail.videoUrl, daily.videoUrl);
  assert.equal((await app.request('/api/breakfasts/inconnu')).status, 404);

  const path = new URL(daily.videoUrl).pathname;
  const playback = await app.request(path);
  assert.equal(playback.status, 200);
  assert.equal(playback.headers.get('content-type'), 'video/mp4');
  assert.match(playback.headers.get('content-disposition') ?? '', /^inline;/);
  assert.equal(playback.headers.get('accept-ranges'), 'bytes');
  assert.deepEqual(Buffer.from(await playback.arrayBuffer()), video);

  const download = await app.request('/api/breakfasts/peace/download/video');
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition') ?? '', /^attachment;/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), video);

  const head = await app.request(path, { method: 'HEAD', headers: { Range: 'bytes=2-5' } });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(video.length));
  assert.equal(await head.text(), '');

  for (const [range, start, end] of [['2-5', 2, 5], ['10-', 10, 15], ['-4', 12, 15]] as const) {
    const part = await app.request(path, { headers: { Range: `bytes=${range}` } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), `bytes ${start}-${end}/16`);
    assert.equal(part.headers.get('content-length'), String(end - start + 1));
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), video.subarray(start, end + 1));
  }
  const impossible = await app.request(path, { headers: { Range: 'bytes=16-20' } });
  assert.equal(impossible.status, 416);
  assert.equal(impossible.headers.get('content-range'), 'bytes */16');

  assert.equal((await app.request('/api/breakfasts/peace/download/audio')).status, 404);
  assert.equal((await app.request('/api/breakfasts/rest/media/video')).status, 404);

  const pdf = await app.request(new URL(daily.pdfUrl).pathname);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.match(pdf.headers.get('content-disposition') ?? '', /attachment; filename="koinonia-breakfast-peace.pdf"/);
  assert.match(await pdf.text(), /^%PDF-1\.4/);
});

test('local demonstration media and unpublished records never enter the public catalogue', async t => {
  const root = await mkdtemp(join(tmpdir(), 'koinonia-unpublished-breakfasts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const demo = SEED_BREAKFAST_VIDEOS[0].id;
  const folder = join(root, 'breakfasts', demo);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'video.mp4'), 'an old video file');
  const rows = [rowFor('private', { status: 'draft' }), rowFor('archived', { status: 'archived' }),
    rowFor('scheduled', { status: 'scheduled', published_on: '2099-11-22' })];
  const app = createApp({
    config: { API_URL: 'http://localhost:3000', DATA_DIR: root, origins: [] } as Parameters<typeof createApp>[0]['config'],
    pool: catalogueDb(rows),
    verifyIdentity: async () => 'user_123',
  });
  assert.deepEqual(await (await app.request('/api/breakfasts')).json(), []);
  assert.equal((await app.request('/api/breakfasts/today')).status, 404);
  assert.equal((await app.request('/api/breakfasts/' + demo)).status, 404);
  assert.equal((await app.request('/api/breakfasts/' + demo + '/media/video')).status, 404);
  rows.push(rowFor('publication-admin'));
  assert.equal((await (await app.request('/api/breakfasts/today')).json()).id, 'publication-admin');
  const items = await (await app.request('/api/breakfasts')).json();
  assert.deepEqual(items.map((item: { id: string }) => item.id), ['publication-admin']);
});

test('development catalogue and thumbnails follow the LAN request origin', async t => {
  const root = await mkdtemp(join(tmpdir(), 'koinonia-lan-media-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = SEED_BREAKFAST_VIDEOS[0].id;
  const directory = join(root, 'breakfasts', id);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'video.mp4'), 'video');
  const thumbnail = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  await writeFile(join(directory, 'thumbnail.jpg'), thumbnail);
  const app = createApp({
    config: { API_URL: 'http://localhost:3000', DATA_DIR: root, NODE_ENV: 'development', origins: [] } as Parameters<typeof createApp>[0]['config'],
    pool: catalogueDb([rowFor(id)]),
    verifyIdentity: async () => 'user_123',
  });
  const origin = 'http://192.168.1.40:3000';
  for (const endpoint of ['/api/breakfasts/today', '/api/breakfasts/' + id]) {
    const item = await (await app.request(origin + endpoint)).json();
    assert.equal(new URL(item.videoUrl).origin, origin);
    assert.equal(new URL(item.thumbnailUrl).origin, origin);
    const image = await app.request(item.thumbnailUrl);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), thumbnail);
    assert.equal(item.publishedOn, '2026-11-21');
  }
});

test('a published video serves its selected PDF and reading cover independently of its poster', async t => {
  const root = await mkdtemp(join(tmpdir(), 'koinonia-reading-assets-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rows: DbBreakfastRow[] = [];
  const app = createApp({
    config: { API_URL: 'http://localhost:3000', DATA_DIR: root, origins: [] } as Parameters<typeof createApp>[0]['config'],
    pool: catalogueDb(rows),
    verifyIdentity: async () => 'user_123',
  });
  for (const seed of SEED_BREAKFAST_VIDEOS) {
    const directory = join(root, 'breakfasts', seed.id);
    const reading = { scriptureRef: 'Jean 15.4', summary: seed.title + ' introduction', text: seed.title + ' texte intégral.', readTime: '2 min de lecture' };
    const pdf = Buffer.from('%PDF-1.4 original ' + seed.id);
    const cover = Buffer.from('original JPEG ' + seed.id);
    rows.push(rowFor(seed.id, {
      title: seed.title, summary: reading.summary, body: reading.text, scripture_ref: reading.scriptureRef,
      cover_key: 'breakfasts/' + seed.id + '/cover.jpg', pdf_key: 'breakfasts/' + seed.id + '/document.pdf',
    }));
    await mkdir(directory, { recursive: true });
    await Promise.all([
      writeFile(join(directory, 'video.mp4'), 'video ' + seed.id),
      writeFile(join(directory, 'document.pdf'), pdf),
      writeFile(join(directory, 'cover.jpg'), cover),
      writeFile(join(directory, 'thumbnail.jpg'), 'a different frame from the video'),
    ]);
    const detail = await (await app.request('/api/breakfasts/' + seed.id)).json();
    assert.equal(detail.id, seed.id);
    assert.equal(detail.format, 'both');
    assert.equal(detail.text, reading.text);
    assert.equal(detail.summary, reading.summary);
    assert.equal(detail.scriptureRef, reading.scriptureRef);
    const document = await app.request(new URL(detail.pdfUrl).pathname);
    assert.equal(document.headers.get('content-type'), 'application/pdf');
    assert.deepEqual(Buffer.from(await document.arrayBuffer()), pdf);
    const image = await app.request(new URL(detail.coverUrl).pathname);
    assert.equal(image.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), cover);
    assert.equal(await (await app.request(detail.thumbnailUrl)).text(), 'a different frame from the video');
  }
  const catalogue = await (await app.request('/api/breakfasts')).json();
  for (const seed of SEED_BREAKFAST_VIDEOS) {
    assert.equal(catalogue.filter((item: { id: string }) => item.id === seed.id).length, 1);
  }
});

test('two Breakfasts published the same day feature the most recent publication (08:45 over 08:40)', async () => {
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Africa/Douala' }).format(new Date());
  const earlierVideo = rowFor('matin-0840', {
    title: 'Publication 08h40',
    format: 'both',
    published_on: today,
    publish_time: '08:40',
    video_key: 'breakfasts/matin-0840/video.mp4',
    created_at: `${today}T07:40:00Z`,
    updated_at: `${today}T07:40:00Z`,
  });
  const laterText = rowFor('matin-0845', {
    title: 'Publication 08h45',
    format: 'text',
    published_on: today,
    publish_time: '08:45',
    video_key: null,
    created_at: `${today}T07:45:00Z`,
    updated_at: `${today}T07:45:00Z`,
  });

  // Même si la base renvoie 08h40 en premier, le tri place toujours 08h45 à la une.
  const app = createApp({
    config: { API_URL: 'http://localhost:3000', DATA_DIR: '/tmp', origins: [] } as Parameters<typeof createApp>[0]['config'],
    pool: catalogueDb([earlierVideo, laterText]),
    verifyIdentity: async () => 'user_123',
  });

  const catalogue = await (await app.request('/api/breakfasts')).json() as Array<{ id: string; publishTime?: string }>;
  assert.deepEqual(catalogue.map(item => item.id), ['matin-0845', 'matin-0840']);
  assert.equal(catalogue[0]?.publishTime, '08:45');

  const featured = await (await app.request('/api/breakfasts/today')).json() as { id: string; title: string };
  assert.equal(featured.id, 'matin-0845');
  assert.equal(featured.title, 'Publication 08h45');
});

test('cover image stored on R2 serves with exact image Content-Type for text and both Breakfasts', async () => {
  const row = rowFor('lecture-png', {
    format: 'text',
    video_key: null,
    cover_key: 'library/cover-matin.png',
  });
  const r2 = {
    async headObject(key: string) {
      return key === 'library/cover-matin.png' ? { size: 1234, contentType: 'image/png' } : null;
    },
    async getSignedMediaUrl(key: string, opts: { contentType?: string }) {
      return `https://r2.example.invalid/${encodeURIComponent(key)}?ct=${encodeURIComponent(opts.contentType ?? '')}`;
    },
  } as unknown as NonNullable<Parameters<typeof createApp>[0]['r2']>;

  const app = createApp({
    config: { API_URL: 'http://localhost:3000', DATA_DIR: '/tmp', origins: [] } as Parameters<typeof createApp>[0]['config'],
    pool: catalogueDb([row]),
    verifyIdentity: async () => 'user_123',
    r2,
  });

  const headRes = await app.request('/api/breakfasts/lecture-png/media/cover', { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('content-type'), 'image/png');

  const getRes = await app.request('/api/breakfasts/lecture-png/media/cover');
  assert.equal(getRes.status, 302);
  assert.match(getRes.headers.get('location') ?? '', /ct=image%2Fpng/);
});
