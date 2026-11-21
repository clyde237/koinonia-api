import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { SEED_BREAKFAST_VIDEOS } from '../src/seed-breakfasts.js';
import { generateBreakfastPdfBuffer, getBreakfastById } from '../src/breakfasts.js';

test('Breakfasts API generates a PDF from the meditation', () => {
  const item = getBreakfastById('peace')!;
  const pdf = generateBreakfastPdfBuffer(item).toString('utf8');
  assert.ok(pdf.startsWith('%PDF-1.4'));
  assert.ok(pdf.includes('%%EOF'));
  assert.ok(pdf.includes('/Type /Catalog'));
  assert.ok(pdf.includes(item.title));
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
    pool: {} as Parameters<typeof createApp>[0]['pool'],
    verifyIdentity: async () => 'user_123',
  });

  const list = await app.request('/api/breakfasts');
  assert.equal(list.status, 200);
  const catalogue = await list.json();
  assert.equal(catalogue.length, 4);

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

test('imported video meditations lead the catalogue and the first available video is featured', async t => {
  const root = await mkdtemp(join(tmpdir(), 'koinonia-seed-breakfasts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = createApp({
    config: {
      API_URL: 'http://localhost:3000',
      DATA_DIR: root,
      origins: [],
    } as Parameters<typeof createApp>[0]['config'],
    pool: {} as Parameters<typeof createApp>[0]['pool'],
    verifyIdentity: async () => 'user_123',
  });

  const [first, second] = SEED_BREAKFAST_VIDEOS;
  const seedMp4 = (id: string) => join(root, 'breakfasts', id, 'video.mp4');
  const publish = async (id: string) => {
    await mkdir(join(root, 'breakfasts', id), { recursive: true });
    await writeFile(seedMp4(id), 'video fixture');
  };
  await publish(second.id);

  const fallback = await (await app.request('/api/breakfasts/today')).json();
  assert.equal(fallback.id, second.id);
  assert.equal((await app.request(`/api/breakfasts/${first.id}`)).status, 404);
  await Promise.all(SEED_BREAKFAST_VIDEOS.map(video => publish(video.id)));

  const today = await (await app.request('/api/breakfasts/today')).json();
  assert.equal(today.id, first.id);
  assert.equal(today.title, first.title);
  assert.equal(today.format, 'video');
  assert.equal(today.duration, '9:42');
  assert.equal(today.pdfUrl, undefined);
  assert.equal((await app.request(`/api/breakfasts/${first.id}/download/pdf`)).status, 404);

  const catalogue = await (await app.request('/api/breakfasts')).json();
  assert.deepEqual(catalogue.filter((item: { format: string }) => item.format === 'video')
    .map((item: { id: string }) => item.id), SEED_BREAKFAST_VIDEOS.map(video => video.id));
  assert.ok(catalogue.find((item: { id: string; pdfUrl?: string }) => item.id === 'peace')?.pdfUrl);
});
