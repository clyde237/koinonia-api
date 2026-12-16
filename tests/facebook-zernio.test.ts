import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import type { DbBreakfastRow } from '../src/breakfasts-repository.js';
import { startBreakfastPublishScheduler } from '../src/cron.js';
import type { Config } from '../src/config.js';
import type { R2Storage } from '../src/r2.js';
import { ZernioApiError } from '@zernio/node';
import { type ZernioSdkLike } from '../src/zernio.js';

type StoredFbSettings = {
  id: string;
  account_id: string | null;
  page_id: string | null;
  page_name: string | null;
  updated_by: string | null;
  updated_at: Date;
};

type StoredFbPub = {
  id: string;
  breakfast_id: string | null;
  breakfast_title?: string | null;
  format_kind: 'video' | 'reading' | 'manual';
  zernio_post_id: string | null;
  account_id: string | null;
  page_id: string | null;
  platform_post_id: string | null;
  platform_post_url: string | null;
  content: string;
  media_type: 'none' | 'image' | 'video';
  status: 'published' | 'scheduled' | 'failed' | 'pending';
  error_message: string | null;
  scheduled_for: string | null;
  published_at: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
};

function createTestConfig(overrides: Partial<Config> = {}): Config {
  return {
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: 3000,
    API_URL: 'https://api.koinonia.test',
    NEON_AUTH_URL: 'https://auth.koinonia.test',
    NEON_AUTH_JWKS_URL: 'https://auth.koinonia.test/jwks',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/test',
    DIRECT_DATABASE_URL: 'postgresql://user:pass@localhost:5432/test',
    TRUSTED_ORIGINS: 'http://localhost:5173',
    DATA_DIR: '.data-test',
    origins: ['http://localhost:5173'],
    ZERNIO_API_KEY: 'sk_test_fake_key_only',
    ...overrides,
  };
}

function createFacebookMemoryFixture(role: 'administrator' | 'breakfast_editor' = 'administrator') {
  const breakfastRows = new Map<string, DbBreakfastRow>();
  let fbSettings: StoredFbSettings | null = null;
  const fbPublications: StoredFbPub[] = [];
  const r2Objects = new Map<string, { bytes: Buffer; contentType: string; metadata?: Record<string, string> }>([
    ['breakfasts/seed/video.mp4', { bytes: Buffer.from('video-bytes'), contentType: 'video/mp4', metadata: { duration: '65' } }],
    ['breakfasts/seed/thumbnail.jpg', { bytes: Buffer.from('thumb-bytes'), contentType: 'image/jpeg' }],
    ['library/cover.jpg', { bytes: Buffer.from('cover-bytes'), contentType: 'image/jpeg' }],
  ]);

  const admin = {
    user_id: 'admin-1',
    email: 'admin@koinonia.test',
    name: 'Pasteur Koinonia',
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
      if (normalized.startsWith('SELECT account_id, page_id, page_name')) {
        return { rows: fbSettings ? [fbSettings] : [], rowCount: fbSettings ? 1 : 0 };
      }
      if (normalized.startsWith('INSERT INTO koinonia_facebook_settings')) {
        const [accountId, pageId, pageName, updatedBy] = params as [string, string, string, string];
        fbSettings = {
          id: 'default',
          account_id: accountId,
          page_id: pageId,
          page_name: pageName,
          updated_by: updatedBy,
          updated_at: new Date(),
        };
        return { rows: [fbSettings], rowCount: 1 };
      }
      if (normalized.startsWith('INSERT INTO koinonia_facebook_publications')) {
        const [
          id, breakfastId, formatKind, zernioPostId, accountId, pageId,
          platformPostId, platformPostUrl, content, mediaType, status,
          errorMessage, scheduledFor, publishedAt, createdBy,
        ] = params as [
          string, string | null, 'video' | 'reading' | 'manual', string | null, string | null, string | null,
          string | null, string | null, string, 'none' | 'image' | 'video', 'published' | 'scheduled' | 'failed' | 'pending',
          string | null, string | null, string | null, string | null,
        ];
        const existingIndex = breakfastId
          ? fbPublications.findIndex(p => p.breakfast_id === breakfastId && p.format_kind === formatKind)
          : -1;
        const now = new Date();
        const row: StoredFbPub = {
          id: existingIndex >= 0 ? fbPublications[existingIndex].id : id,
          breakfast_id: breakfastId,
          format_kind: formatKind,
          zernio_post_id: zernioPostId ?? (existingIndex >= 0 ? fbPublications[existingIndex].zernio_post_id : null),
          account_id: accountId ?? (existingIndex >= 0 ? fbPublications[existingIndex].account_id : null),
          page_id: pageId ?? (existingIndex >= 0 ? fbPublications[existingIndex].page_id : null),
          platform_post_id: platformPostId ?? (existingIndex >= 0 ? fbPublications[existingIndex].platform_post_id : null),
          platform_post_url: platformPostUrl ?? (existingIndex >= 0 ? fbPublications[existingIndex].platform_post_url : null),
          content,
          media_type: mediaType,
          status,
          error_message: errorMessage,
          scheduled_for: scheduledFor,
          published_at: publishedAt ?? (existingIndex >= 0 ? fbPublications[existingIndex].published_at : null),
          created_by: createdBy,
          created_at: existingIndex >= 0 ? fbPublications[existingIndex].created_at : now,
          updated_at: now,
        };
        if (existingIndex >= 0) fbPublications[existingIndex] = row;
        else fbPublications.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (normalized.startsWith('SELECT p.*, b.title AS breakfast_title FROM koinonia_facebook_publications')) {
        if (normalized.includes('WHERE p.id = $1')) {
          const targetId = String(params[0]);
          const found = fbPublications.find(p => p.id === targetId);
          return {
            rows: found
              ? [{ ...found, breakfast_title: found.breakfast_id ? (breakfastRows.get(found.breakfast_id)?.title ?? null) : null }]
              : [],
            rowCount: found ? 1 : 0,
          };
        }
        const list = [...fbPublications]
          .reverse()
          .map(p => ({ ...p, breakfast_title: p.breakfast_id ? (breakfastRows.get(p.breakfast_id)?.title ?? null) : null }));
        return { rows: list, rowCount: list.length };
      }
      if (normalized.startsWith("UPDATE koinonia_facebook_publications SET status = 'cancelled'")) {
        const targetId = String(params[0]);
        const idx = fbPublications.findIndex(p => p.id === targetId);
        if (idx < 0) return { rows: [], rowCount: 0 };
        const updated = { ...fbPublications[idx], status: 'cancelled', updated_at: new Date() };
        fbPublications[idx] = updated;
        return { rows: [updated], rowCount: 1 };
      }
      if (normalized.startsWith('UPDATE koinonia_facebook_publications SET status = $2')) {
        const [targetId, nextStatus, platformPostId, platformPostUrl, publishedAt, errorMessage] = params as [
          string,
          string,
          string | null,
          string | null,
          string | null,
          string | null,
        ];
        const idx = fbPublications.findIndex(p => p.id === targetId);
        if (idx < 0) return { rows: [], rowCount: 0 };
        const current = fbPublications[idx];
        const updated = {
          ...current,
          status: nextStatus,
          platform_post_id: platformPostId ?? current.platform_post_id,
          platform_post_url: platformPostUrl ?? current.platform_post_url,
          published_at: publishedAt ?? current.published_at,
          error_message: errorMessage,
          updated_at: new Date(),
        };
        fbPublications[idx] = updated;
        return { rows: [updated], rowCount: 1 };
      }
      if (normalized.startsWith('SELECT id, status, zernio_post_id FROM koinonia_facebook_publications WHERE id = $1')) {
        const targetId = String(params[0]);
        const found = fbPublications.find(p => p.id === targetId);
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }
      if (normalized.startsWith('DELETE FROM koinonia_facebook_publications WHERE id = $1')) {
        const targetId = String(params[0]);
        const idx = fbPublications.findIndex(p => p.id === targetId);
        if (idx >= 0) {
          fbPublications.splice(idx, 1);
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith('SELECT * FROM koinonia_facebook_publications WHERE breakfast_id = ANY')) {
        const ids = new Set((params[0] as string[]) ?? []);
        const list = fbPublications.filter(p => p.breakfast_id && ids.has(p.breakfast_id));
        return { rows: list, rowCount: list.length };
      }
      if (normalized.startsWith('SELECT id, title, summary')) {
        if (normalized.includes('WHERE id = $1')) {
          const row = breakfastRows.get(String(params[0]));
          return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
        }
        if (normalized.includes("WHERE status = 'scheduled'")) {
          const list = [...breakfastRows.values()].filter(row => row.status === 'scheduled' && row.published_on);
          return { rows: list, rowCount: list.length };
        }
        return { rows: [...breakfastRows.values()], rowCount: breakfastRows.size };
      }
      if (normalized.startsWith("UPDATE koinonia_breakfasts SET status = 'published'")) {
        const promoted: DbBreakfastRow[] = [];
        const now = Date.now();
        for (const [id, row] of breakfastRows.entries()) {
          if (row.status !== 'scheduled' || !row.published_on) continue;
          const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(row.publish_time) ? row.publish_time : '06:00';
          const dueMs = Date.parse(`${String(row.published_on).slice(0, 10)}T${time}:00+01:00`);
          if (Number.isFinite(dueMs) && dueMs <= now) {
            const updated: DbBreakfastRow = { ...row, status: 'published', updated_at: new Date() };
            breakfastRows.set(id, updated);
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
        const current = breakfastRows.get(id);
        const row: DbBreakfastRow = {
          id, title, summary, body, prayer, author, scripture_ref, scripture_text, tags,
          format, status, published_on, publish_time, duration_seconds,
          video_key, audio_key, pdf_key, thumbnail_key, cover_key, video_size_bytes, video_original_bytes,
          created_by: current?.created_by ?? actor, updated_by: actor, created_at: current?.created_at ?? now, updated_at: now,
        };
        breakfastRows.set(id, row);
        return { rows: [row], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Parameters<typeof createApp>[0]['pool'];

  const r2: R2Storage = {
    bucket: 'koinonia-r2-test',
    async uploadFile() { throw new Error('unused'); },
    async uploadBuffer() { throw new Error('unused'); },
    async exists(key) { return r2Objects.has(key); },
    async headObject(key) {
      const obj = r2Objects.get(key);
      return obj ? { size: obj.bytes.length, contentType: obj.contentType, metadata: obj.metadata } : null;
    },
    async deleteKeys() {},
    async getSignedMediaUrl(key, opts) {
      return `https://r2-signed.koinonia.test/${key}?ct=${encodeURIComponent(opts?.contentType ?? '')}`;
    },
    async readText() { return undefined; },
    async listObjects() { return { items: [] }; },
    async downloadFile() {},
    async getUsageStats() { return { configured: true, bucket: 'koinonia-r2-test', totalBytes: 0, objectCount: 0, quotaBytes: 10_000_000_000 }; },
  };

  const adminAuth = {
    api: { async getSession() { return { user: { id: admin.user_id } }; } },
    async handler() { return new Response(null, { status: 404 }); },
  } as unknown as NonNullable<Parameters<typeof createApp>[0]['adminAuth']>;

  return { pool, r2, adminAuth, breakfastRows, fbPublications };
}

function createMockZernio() {
  const createdPosts: Array<{
    body: Parameters<ZernioSdkLike['posts']['createPost']>[0]['body'];
    headers?: { 'Idempotency-Key'?: string };
  }> = [];
  const deletedPostIds: string[] = [];
  let selectedPage = 'page-1';
  let analytics402 = false;

  const client: ZernioSdkLike = {
    accounts: {
      async listAccounts() {
        return {
          data: {
            accounts: [
              { _id: 'acc-fb-1', platform: 'facebook', username: 'koinonia.cm', displayName: 'Koinonia Officiel', isActive: true },
            ],
            hasAnalyticsAccess: !analytics402,
          },
        };
      },
      async getAllAccountsHealth() {
        return {
          data: {
            accounts: [{ accountId: 'acc-fb-1', platform: 'facebook', status: 'healthy', canPost: true, canFetchAnalytics: true, needsReconnect: false }],
          },
        };
      },
      async getFollowerStats() {
        return {
          data: {
            accounts: [{ _id: 'acc-fb-1', currentFollowers: 1420, growth: 45, growthPercentage: 3.3 }],
            stats: {
              'acc-fb-1': [
                { date: '2026-11-29', followers: 1405 },
                { date: '2026-11-30', followers: 1420 },
              ],
            },
          },
        };
      },
      async deletePost({ path }) {
        deletedPostIds.push(path.postId);
        return { data: { message: 'Post deleted' } };
      },
    },
    connect: {
      async getFacebookPages() {
        return {
          data: {
            pages: [
              { id: 'page-1', name: 'Koinonia Officiel', fan_count: 1420, category: 'Religious Organization' },
              { id: 'page-2', name: 'Koinonia Jeunesse', fan_count: 380, category: 'Community' },
            ],
            selectedPageId: selectedPage,
          },
        };
      },
      async updateFacebookPage({ body }) {
        selectedPage = body.selectedPageId;
        const name = selectedPage === 'page-2' ? 'Koinonia Jeunesse' : 'Koinonia Officiel';
        return { data: { selectedPage: { id: selectedPage, name } } };
      },
    },
    media: {
      async getMediaPresignedUrl({ body }) {
        return { data: { uploadUrl: `https://upload.zernio.test/${body.filename}`, publicUrl: `https://cdn.zernio.test/${body.filename}`, key: body.filename, expiresIn: 3600 } };
      },
    },
    posts: {
      async createPost({ body, headers }) {
        createdPosts.push({ body, headers });
        const idx = createdPosts.length;
        return {
          data: {
            post: {
              _id: `zpost-${idx}`,
              status: body.scheduledFor ? 'scheduled' : 'published',
              publishedAt: body.scheduledFor ? undefined : '2026-11-30T08:00:00.000Z',
              scheduledFor: body.scheduledFor,
              platforms: [
                {
                  platform: 'facebook',
                  accountId: body.platforms?.[0]?.accountId ?? 'acc-fb-1',
                  status: body.scheduledFor ? 'scheduled' : 'published',
                  platformPostId: `fb_${idx}`,
                  platformPostUrl: `https://facebook.com/page/posts/fb_${idx}`,
                },
              ],
            },
          },
        };
      },
      async deletePost({ path }) {
        deletedPostIds.push(path.postId);
        return { data: { message: 'Post deleted' } };
      },
    },
    analytics: {
      async getFacebookPageInsights() {
        if (analytics402) {
          throw new ZernioApiError('Analytics add-on required', 402, 'ANALYTICS_ADDON_REQUIRED');
        }
        return {
          data: {
            dateRange: { since: '2026-11-01', until: '2026-11-30' },
            metrics: {
              page_media_view: { total: 4820, values: [{ date: '2026-11-29', value: 620 }, { date: '2026-11-30', value: 710 }] },
              page_total_media_view_unique: { total: 2910, values: [] },
              page_views_total: { total: 540, values: [] },
              page_post_engagements: { total: 390, values: [] },
              page_video_views: { total: 1120, values: [] },
              page_follows: { total: 1420, values: [] },
              followers_gained: { total: 52, values: [] },
              followers_lost: { total: 7, values: [] },
            },
            unavailableMetrics: [],
          },
        };
      },
      async getAnalytics() {
        return {
          data: {
            posts: [
              {
                _id: 'ap-1',
                content: 'Breakfast du matin · Marcher dans la lumière',
                publishedAt: '2026-11-30T06:00:00.000Z',
                platformPostUrl: 'https://facebook.com/page/posts/fb_1',
                mediaType: 'video',
                analytics: { impressions: 840, reach: 610, likes: 74, comments: 12, shares: 9, clicks: 31, views: 410, engagementRate: 15.6 },
              },
            ],
          },
        };
      },
      async getFacebookDemographics() {
        return {
          data: {
            demographics: {
              country: [{ dimension: 'CM', value: 980 }, { dimension: 'FR', value: 210 }],
              city: [{ dimension: 'Douala', value: 520 }],
            },
          },
        };
      },
      async deletePost({ path }) {
        deletedPostIds.push(path.postId);
        return { data: { message: 'Post deleted' } };
      },
    },
  };

  return {
    client,
    createdPosts,
    deletedPostIds,
    setAnalytics402(value: boolean) { analytics402 = value; },
  };
}

test('Unconfigured Zernio returns clear setup status without blocking app operations', async () => {
  const { pool, r2, adminAuth } = createFacebookMemoryFixture();
  const app = createApp({
    config: createTestConfig({ ZERNIO_API_KEY: undefined }),
    pool,
    verifyIdentity: async () => 'user-1',
    adminAuth,
    r2,
  });

  const statusRes = await app.request('/api/admin/facebook/status');
  assert.equal(statusRes.status, 200);
  const status = await statusRes.json() as { configured: boolean; connected: boolean };
  assert.equal(status.configured, false);
  assert.equal(status.connected, false);

  const analyticsRes = await app.request('/api/admin/facebook/analytics');
  assert.equal(analyticsRes.status, 200);
  const analytics = await analyticsRes.json() as { analyticsAvailable: boolean; unavailableReason: string };
  assert.equal(analytics.analyticsAvailable, false);
  assert.equal(analytics.unavailableReason, 'not_configured');
});

test('Facebook page discovery, page selection, manual posting, and permission checks work via Zernio', async () => {
  const { pool, r2, adminAuth } = createFacebookMemoryFixture();
  const zernio = createMockZernio();
  const app = createApp({
    config: createTestConfig(),
    pool,
    verifyIdentity: async () => 'user-1',
    adminAuth,
    r2,
    zernioClient: zernio.client,
  });

  const statusRes = await app.request('/api/admin/facebook/status');
  assert.equal(statusRes.status, 200);
  const status = await statusRes.json() as { connected: boolean; pages: Array<{ id: string }>; selectedPageId: string };
  assert.equal(status.connected, true);
  assert.equal(status.pages.length, 2);
  assert.equal(status.selectedPageId, 'page-1');

  const putRes = await app.request('/api/admin/facebook/page', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
    body: JSON.stringify({ accountId: 'acc-fb-1', pageId: 'page-2' }),
  });
  assert.equal(putRes.status, 200);
  const saved = await putRes.json() as { pageId: string; pageName: string };
  assert.equal(saved.pageId, 'page-2');
  assert.equal(saved.pageName, 'Koinonia Jeunesse');

  const postRes = await app.request('/api/admin/facebook/posts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
    body: JSON.stringify({ content: 'Annonce spéciale veillée ce vendredi !' }),
  });
  assert.equal(postRes.status, 201);
  assert.equal(zernio.createdPosts.length, 1);
  assert.equal(zernio.createdPosts[0].body.platforms?.[0]?.platformSpecificData?.pageId, 'page-2');
  assert.equal(zernio.createdPosts[0].body.publishNow, true);

  // Scoped editor has breakfasts:share (can publish) but cannot read admin analytics
  const editorFixture = createFacebookMemoryFixture('breakfast_editor');
  const editorApp = createApp({
    config: createTestConfig(),
    pool: editorFixture.pool,
    verifyIdentity: async () => 'user-1',
    adminAuth: editorFixture.adminAuth,
    r2: editorFixture.r2,
    zernioClient: zernio.client,
  });
  const deniedAnalytics = await editorApp.request('/api/admin/facebook/analytics');
  assert.equal(deniedAnalytics.status, 403);
});

test('Publishing a Breakfast immediately publishes to both app and Facebook in BOTH formats (video + reading)', async () => {
  const { pool, r2, adminAuth } = createFacebookMemoryFixture();
  const zernio = createMockZernio();
  const app = createApp({
    config: createTestConfig(),
    pool,
    verifyIdentity: async () => 'user-1',
    adminAuth,
    r2,
    zernioClient: zernio.client,
  });

  const createRes = await app.request('/api/admin/breakfasts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
    body: JSON.stringify({
      title: 'Devenir un allié de Dieu',
      summary: 'Résumé inspirant du matin',
      text: 'Texte complet de méditation pour la lecture.',
      prayer: 'Seigneur, fortifie notre foi.',
      scriptureRef: '2 Samuel 8:6-8',
      format: 'both',
      status: 'published',
      publishedOn: '2026-11-30',
      publishTime: '06:00',
      media: {
        video: 'breakfasts/seed/video.mp4',
        cover: 'library/cover.jpg',
      },
    }),
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json() as {
    item: { id: string; status: string; facebookPublications?: Array<{ formatKind: string; status: string }> };
    facebookSummary?: { attempted: boolean; publications: Array<{ formatKind: string; status: string }> };
  };

  assert.equal(created.item.status, 'published');
  assert.equal(zernio.createdPosts.length, 2);

  const videoPost = zernio.createdPosts.find(p => p.body.mediaItems?.[0]?.type === 'video');
  const readingPost = zernio.createdPosts.find(p => p.body.mediaItems?.[0]?.type === 'image');
  assert.ok(videoPost, 'Video post must be published to Facebook');
  assert.ok(readingPost, 'Reading post must be published to Facebook');
  assert.ok(videoPost.body.mediaItems?.[0]?.url.startsWith('https://r2-signed.koinonia.test/breakfasts/seed/video.mp4'));
  assert.ok(readingPost.body.mediaItems?.[0]?.url.startsWith('https://r2-signed.koinonia.test/library/cover.jpg'));
  assert.notEqual(videoPost.headers?.['Idempotency-Key'], readingPost.headers?.['Idempotency-Key']);
  assert.equal(created.item.facebookPublications?.length, 2);

  // Visible immediately on mobile app endpoint
  const mobileRes = await app.request('/api/breakfasts');
  assert.equal(mobileRes.status, 200);
  const mobileList = await mobileRes.json() as Array<{ id: string }>;
  assert.equal(mobileList.length, 1);
  assert.equal(mobileList[0].id, created.item.id);
});

test('Scheduled Breakfasts publish automatically at due time to BOTH mobile app and Facebook without duplication', async () => {
  const { pool, r2, adminAuth, breakfastRows } = createFacebookMemoryFixture();
  const zernio = createMockZernio();
  const config = createTestConfig();
  const app = createApp({
    config,
    pool,
    verifyIdentity: async () => 'user-1',
    adminAuth,
    r2,
    zernioClient: zernio.client,
  });

  // Schedule for a future date -> should NOT trigger Zernio or appear on mobile yet
  const futureRes = await app.request('/api/admin/breakfasts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
    body: JSON.stringify({
      title: 'Méditation programmée',
      summary: 'À venir demain matin',
      text: 'Texte complet de la méditation programmée.',
      format: 'both',
      status: 'scheduled',
      publishedOn: '2099-12-31',
      publishTime: '06:00',
      media: {
        video: 'breakfasts/seed/video.mp4',
        cover: 'library/cover.jpg',
      },
    }),
  });
  assert.equal(futureRes.status, 201);
  assert.equal(zernio.createdPosts.length, 0);
  const mobileBefore = await app.request('/api/breakfasts');
  assert.equal((await mobileBefore.json() as unknown[]).length, 0);

  // Move due date into the past (simulating exact Douala due time reached)
  const stored = breakfastRows.get('meditation-programmee')!;
  breakfastRows.set('meditation-programmee', {
    ...stored,
    published_on: '2020-01-01',
    publish_time: '06:00',
  });

  const scheduler = startBreakfastPublishScheduler(pool, { config, r2, zernioClient: zernio.client });
  await scheduler.runNow();
  scheduler.stop();

  assert.equal(breakfastRows.get('meditation-programmee')?.status, 'published');
  assert.equal(zernio.createdPosts.length, 2);

  // Re-running scheduler must NOT double-post to Facebook
  const schedulerAgain = startBreakfastPublishScheduler(pool, { config, r2, zernioClient: zernio.client });
  await schedulerAgain.runNow();
  schedulerAgain.stop();
  assert.equal(zernio.createdPosts.length, 2);

  const mobileAfter = await app.request('/api/breakfasts');
  const mobileItems = await mobileAfter.json() as Array<{ id: string; status?: string }>;
  assert.equal(mobileItems.length, 1);
  assert.equal(mobileItems[0].id, 'meditation-programmee');
});

test('Facebook Page Analytics endpoint returns metrics and handles 402 plan restriction cleanly', async () => {
  const { pool, r2, adminAuth } = createFacebookMemoryFixture();
  const zernio = createMockZernio();
  const app = createApp({
    config: createTestConfig(),
    pool,
    verifyIdentity: async () => 'user-1',
    adminAuth,
    r2,
    zernioClient: zernio.client,
  });

  const res = await app.request('/api/admin/facebook/analytics?fromDate=2026-11-01&toDate=2026-11-30');
  assert.equal(res.status, 200);
  const body = await res.json() as {
    analyticsAvailable: boolean;
    kpis: { mediaViews: number; followers: number; postEngagements: number };
    posts: Array<{ impressions: number }>;
    demographics: { countries: Array<{ dimension: string; value: number }> };
  };
  assert.equal(body.analyticsAvailable, true);
  assert.equal(body.kpis.mediaViews, 4820);
  assert.equal(body.kpis.followers, 1420);
  assert.equal(body.kpis.postEngagements, 390);
  assert.equal(body.posts.length, 1);
  assert.equal(body.posts[0].impressions, 840);
  assert.equal(body.demographics.countries[0].dimension, 'CM');

  zernio.setAnalytics402(true);
  const addonRes = await app.request('/api/admin/facebook/analytics');
  assert.equal(addonRes.status, 200);
  const addonBody = await addonRes.json() as { analyticsAvailable: boolean; unavailableReason: string };
  assert.equal(addonBody.analyticsAvailable, false);
  assert.equal(addonBody.unavailableReason, 'addon_required');
});

test('POST /api/admin/facebook/publications/:id/cancel cancels scheduled post on Zernio and rejects published posts', async () => {
  const { pool, r2, adminAuth } = createFacebookMemoryFixture();
  const zernio = createMockZernio();
  const app = createApp({
    config: createTestConfig(),
    pool,
    verifyIdentity: async () => 'user-1',
    adminAuth,
    r2,
    zernioClient: zernio.client,
  });

  const scheduledRes = await app.request('/api/admin/facebook/posts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
    body: JSON.stringify({
      content: 'Diffusion programmée test',
      scheduledFor: '2026-12-20T06:30:00+01:00',
    }),
  });
  assert.equal(scheduledRes.status, 201);
  const scheduledBody = await scheduledRes.json() as {
    publications: Array<{ id: string; status: string; zernioPostId: string | null }>;
  };
  const scheduledId = scheduledBody.publications[0].id;
  const scheduledZernioId = scheduledBody.publications[0].zernioPostId;
  assert.equal(scheduledBody.publications[0].status, 'scheduled');
  assert.ok(scheduledZernioId);

  const cancelRes = await app.request(`/api/admin/facebook/publications/${encodeURIComponent(scheduledId)}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
    body: '{}',
  });
  assert.equal(cancelRes.status, 200);
  const cancelBody = await cancelRes.json() as { publication: { id: string; status: string } };
  assert.equal(cancelBody.publication.id, scheduledId);
  assert.equal(cancelBody.publication.status, 'cancelled');
  assert.deepEqual(zernio.deletedPostIds, [scheduledZernioId]);

  const publishedRes = await app.request('/api/admin/facebook/posts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
    body: JSON.stringify({ content: 'Déjà publié sur Facebook' }),
  });
  assert.equal(publishedRes.status, 201);
  const publishedBody = await publishedRes.json() as {
    publications: Array<{ id: string; status: string }>;
  };
  const publishedId = publishedBody.publications[0].id;
  assert.equal(publishedBody.publications[0].status, 'published');

  const rejectRes = await app.request(`/api/admin/facebook/publications/${encodeURIComponent(publishedId)}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
    body: '{}',
  });
  assert.equal(rejectRes.status, 409);
  const rejectBody = await rejectRes.json() as { error: string };
  assert.match(rejectBody.error, /déjà été publiée/i);
});

test('DELETE /api/admin/facebook/publications/:id deletes failed or cancelled diffusions and rejects published ones', async () => {
  const { pool, r2, adminAuth, fbPublications } = createFacebookMemoryFixture();
  const zernio = createMockZernio();
  const app = createApp({
    config: createTestConfig(),
    pool,
    verifyIdentity: async () => 'user-1',
    adminAuth,
    r2,
    zernioClient: zernio.client,
  });

  fbPublications.push({
    id: 'pub-failed-1',
    breakfast_id: 'bf-1',
    format_kind: 'video',
    zernio_post_id: null,
    account_id: null,
    page_id: null,
    platform_post_id: null,
    platform_post_url: null,
    content: 'Échec test',
    media_type: 'video',
    status: 'failed',
    error_message: 'Aucune page Facebook connectée',
    scheduled_for: null,
    published_at: null,
    created_by: 'admin-1',
    created_at: new Date(),
    updated_at: new Date(),
  });

  const delFailedRes = await app.request('/api/admin/facebook/publications/pub-failed-1', {
    method: 'DELETE',
    headers: { Origin: 'http://localhost:5173' },
  });
  assert.equal(delFailedRes.status, 200);
  assert.equal(fbPublications.some(p => p.id === 'pub-failed-1'), false);

  const publishedRes = await app.request('/api/admin/facebook/posts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
    body: JSON.stringify({ content: 'Publication active' }),
  });
  assert.equal(publishedRes.status, 201);
  const publishedBody = await publishedRes.json() as {
    publications: Array<{ id: string }>;
  };
  const publishedId = publishedBody.publications[0].id;

  const delPublishedRes = await app.request(`/api/admin/facebook/publications/${encodeURIComponent(publishedId)}`, {
    method: 'DELETE',
    headers: { Origin: 'http://localhost:5173' },
  });
  assert.equal(delPublishedRes.status, 409);
  assert.equal(fbPublications.some(p => p.id === publishedId), true);
});

test('POST /api/admin/facebook/publications/:id/cancel syncs status to published when Zernio reports post already published', async () => {
  const { pool, r2, adminAuth, fbPublications } = createFacebookMemoryFixture();
  const zernio = createMockZernio();
  zernio.client.posts.deletePost = async ({ path }) => {
    return {
      error: {
        error: `Published posts cannot be deleted. To delete it from the platforms, use POST /v1/posts/${path.postId}/unpublish (not supported on Instagram, TikTok or Snapchat).`,
      },
      response: { status: 400 } as Response,
    };
  };
  zernio.client.posts.getPost = async ({ path }) => ({
    data: {
      post: {
        _id: path.postId,
        status: 'published',
        publishedAt: '2026-12-16T06:30:00.000Z',
        platforms: [
          {
            platform: 'facebook',
            status: 'published',
            platformPostId: 'fb_synced_1',
            platformPostUrl: 'https://facebook.com/page/posts/fb_synced_1',
          },
        ],
      },
    },
  });

  fbPublications.push({
    id: 'pub-stale-scheduled',
    breakfast_id: 'bf-1',
    format_kind: 'reading',
    zernio_post_id: '6b1996c79189054f2acbc75c',
    account_id: 'acc-fb-1',
    page_id: 'page-1',
    platform_post_id: null,
    platform_post_url: null,
    content: 'Programmation déjà publiée',
    media_type: 'image',
    status: 'scheduled',
    error_message: null,
    scheduled_for: '2026-12-16T06:30:00.000Z',
    published_at: null,
    created_by: 'admin-1',
    created_at: new Date(),
    updated_at: new Date(),
  });

  const app = createApp({
    config: createTestConfig(),
    pool,
    verifyIdentity: async () => 'user-1',
    adminAuth,
    r2,
    zernioClient: zernio.client,
  });

  const cancelRes = await app.request('/api/admin/facebook/publications/pub-stale-scheduled/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
    body: '{}',
  });
  assert.equal(cancelRes.status, 409);
  const cancelBody = await cancelRes.json() as { error: string };
  assert.match(cancelBody.error, /déjà été publiée/i);

  const updated = fbPublications.find(p => p.id === 'pub-stale-scheduled');
  assert.equal(updated?.status, 'published');
  assert.equal(updated?.platform_post_url, 'https://facebook.com/page/posts/fb_synced_1');
});
