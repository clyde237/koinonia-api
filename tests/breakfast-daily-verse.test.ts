import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { parseBibleReference, resolveBibleVerseReference } from '../src/bible-reference.js';
import type { DbBreakfastRow } from '../src/breakfasts-repository.js';
import type { Config } from '../src/config.js';

function createBreakfastVerseFixture() {
  const rows = new Map<string, DbBreakfastRow>();
  const admin = {
    user_id: 'admin-1',
    email: 'admin@example.invalid',
    name: 'Pasteur Test',
    role: 'administrator' as const,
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
        if (normalized.includes('WHERE lower(id) = $1')) {
          const id = String(params[0]).toLowerCase();
          const found = [...rows.values()].find(row => row.id.toLowerCase() === id);
          return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
        }
        return { rows: [...rows.values()], rowCount: rows.size };
      }
      if (normalized.startsWith('INSERT INTO koinonia_breakfasts') || normalized.startsWith('UPDATE koinonia_breakfasts SET title')) {
        const isUpdate = normalized.startsWith('UPDATE');
        const [
          id, title, summary, body, prayer, author, scripture_ref, scripture_text, tags,
          format, status, published_on, publish_time, duration_seconds, actor,
          video_key, audio_key, pdf_key, thumbnail_key, cover_key, video_size_bytes, video_original_bytes,
          p22, p23, p24,
        ] = params as [
          string, string, string, string, string, string, string, string, string[],
          DbBreakfastRow['format'], DbBreakfastRow['status'], string | null, string, number, string,
          string | null, string | null, string | null, string | null, string | null, number, number,
          unknown, unknown, unknown,
        ];
        const daily_verse_ref = isUpdate ? String(p23 ?? '') : String(p22 ?? '');
        const daily_verse_ref_en = isUpdate ? String(p24 ?? '') : String(p23 ?? '');
        const now = new Date();
        const current = rows.get(id);
        const row: DbBreakfastRow = {
          id, title, summary, body, prayer, author, scripture_ref, scripture_text, tags,
          format, status, published_on, publish_time, duration_seconds,
          video_key, audio_key, pdf_key, thumbnail_key, cover_key, video_size_bytes, video_original_bytes,
          daily_verse_ref,
          daily_verse_ref_en,
          created_by: current?.created_by ?? actor,
          updated_by: actor,
          created_at: current?.created_at ?? now,
          updated_at: now,
          revision: now.toISOString(),
        };
        rows.set(id, row);
        return { rows: [row], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Parameters<typeof createApp>[0]['pool'];

  const adminAuth = {
    api: {
      async getSession({ headers }: { headers: Headers }) {
        return headers.has('Authorization') ? null : { user: { id: admin.user_id } };
      },
    },
    async handler() {
      return Response.json({ status: true });
    },
  } as unknown as NonNullable<Parameters<typeof createApp>[0]['adminAuth']>;

  const config = {
    origins: ['http://localhost:5173', 'http://localhost:8081'],
    API_URL: 'http://localhost:3000',
    NODE_ENV: 'test',
    DATA_DIR: '/tmp',
  } as unknown as Config;

  const app = createApp({
    config,
    pool,
    r2: null,
    adminAuth,
    verifyIdentity: async () => 'mobile-user',
  });

  return { app, rows };
}

test('parseBibleReference and resolveBibleVerseReference support French book names, abbreviations, and ranges', () => {
  assert.deepEqual(parseBibleReference('2cor5: 10-21'), { bookId: '2corinthiens', chapter: 5, verse: 10 });
  assert.deepEqual(parseBibleReference('2 Cor 5:17'), { bookId: '2corinthiens', chapter: 5, verse: 17 });
  assert.deepEqual(parseBibleReference('1Jn 4.8'), { bookId: '1jean', chapter: 4, verse: 8 });
  assert.deepEqual(parseBibleReference('Ps 23'), { bookId: 'psaumes', chapter: 23, verse: undefined });
  assert.deepEqual(parseBibleReference('Ésaïe 40:31'), { bookId: 'esaie', chapter: 40, verse: 31 });

  const resolved = resolveBibleVerseReference('2cor5:17');
  assert.ok(resolved);
  assert.equal(resolved.bookId, '2corinthiens');
  assert.equal(resolved.bookName, '2 Corinthiens');
  assert.equal(resolved.chapter, 5);
  assert.equal(resolved.number, 17);
  assert.match(resolved.text, /nouvelle créature|nouvelles/i);

  assert.equal(resolveBibleVerseReference('Psaumes 23'), null);
  assert.equal(resolveBibleVerseReference('Jean 99:99'), null);
  assert.equal(resolveBibleVerseReference('LivreInexistant 1:1'), null);

  const resolvedEn = resolveBibleVerseReference('2 Corinthians 5:17', 'nkjv');
  assert.ok(resolvedEn);
  assert.equal(resolvedEn.bookId, '2corinthiens');
  assert.equal(resolvedEn.bookName, '2 Corinthians');
  assert.equal(resolvedEn.version, 'nkjv');
  assert.equal(resolvedEn.versionName, 'New King James Version');
  assert.match(resolvedEn.text, /new creation/i);
});

test('Breakfast API validates dailyVerseRef, normalizes it, and exposes resolved dailyVerse on public catalogue', async () => {
  const { app } = createBreakfastVerseFixture();
  const headers = { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' };

  const badRes = await app.request('/api/admin/breakfasts', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: 'Référence invalide',
      format: 'text',
      status: 'draft',
      dailyVerseRef: 'Jean 99:99',
    }),
  });
  assert.equal(badRes.status, 400);

  const createRes = await app.request('/api/admin/breakfasts', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: 'Nouvelle créature',
      format: 'text',
      status: 'published',
      publishedOn: '2026-12-14',
      publishTime: '06:00',
      scriptureRef: '2cor5: 10-21',
      dailyVerseRef: '2cor5:17',
      dailyVerseRefEn: '2 Cor 5:17',
      text: 'Méditation basée sur 2 Corinthiens 5:10-21.',
    }),
  });
  assert.equal(createRes.status, 201, await createRes.clone().text());
  const createdBody = await createRes.json();
  assert.equal(createdBody.item.dailyVerseRef, '2 Corinthiens 5:17');
  assert.equal(createdBody.item.dailyVerseRefEn, '2 Corinthians 5:17');
  assert.equal(createdBody.item.dailyVerseEn.versionName, 'New King James Version');
  assert.match(createdBody.item.dailyVerseEn.text, /new creation/i);
  assert.equal(createdBody.item.scriptureRef, '2cor5: 10-21');
  assert.equal(createdBody.item.dailyVerse.bookId, '2corinthiens');
  assert.equal(createdBody.item.dailyVerse.chapter, 5);
  assert.equal(createdBody.item.dailyVerse.number, 17);

  const todayRes = await app.request('/api/breakfasts/today');
  assert.equal(todayRes.status, 200);
  const todayItem = await todayRes.json();
  assert.equal(todayItem.dailyVerseRef, '2 Corinthiens 5:17');
  assert.equal(todayItem.dailyVerseRefEn, '2 Corinthians 5:17');
  assert.equal(todayItem.dailyVerseEn.bookName, '2 Corinthians');
  assert.match(todayItem.dailyVerseEn.text, /new creation/i);
  assert.equal(todayItem.scriptureRef, '2cor5: 10-21');
  assert.equal(todayItem.dailyVerse.bookId, '2corinthiens');
  assert.equal(todayItem.dailyVerse.chapter, 5);
  assert.equal(todayItem.dailyVerse.number, 17);
  assert.match(todayItem.dailyVerse.text, /nouvelles/i);
});
