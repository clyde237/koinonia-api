import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import type { Admin } from '../src/admin.js';
import type { R2Storage } from '../src/r2.js';
import type { EventStatus } from '../src/events-repository.js';

type MemEvent = {
  id: string;
  title: string;
  description: string;
  event_date: string;
  event_time: string;
  location: string;
  image_key: string | null;
  status: EventStatus;
  featured: boolean;
  community_id: string | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date;
};

function createEventsFixture() {
  const admins = new Map<string, Admin>([
    ['admin-1', { user_id: 'admin-1', email: 'admin@example.invalid', name: 'Pasteur Admin', role: 'administrator', active: true, must_change_password: false }],
    ['comm-admin-1', { user_id: 'comm-admin-1', email: 'comm@example.invalid', name: 'Resp Communauté', role: 'community_admin', active: true, must_change_password: false }],
    ['animator-1', { user_id: 'animator-1', email: 'animation@example.invalid', name: 'Animation', role: 'community_animator', active: true, must_change_password: false }],
    ['editor-1', { user_id: 'editor-1', email: 'editor@example.invalid', name: 'Éditeur', role: 'breakfast_editor', active: true, must_change_password: false }],
  ]);

  const events = new Map<string, MemEvent>();
  const communities = new Set(['groupe-1', 'groupe-2']);
  const assignments = new Map([['comm-admin-1', 'groupe-1'], ['animator-1', 'groupe-1']]);
  const r2Objects = new Map<string, { contentType: string; size: number; etag: string }>([
    ['library/affiche-veillee.jpg', { contentType: 'image/jpeg', size: 2048, etag: 'etag-evt-1' }],
    ['library/affiche-conference.png', { contentType: 'image/png', size: 4096, etag: 'etag-evt-2' }],
  ]);

  let activeAdminId = 'admin-1';

  const pool = {
    async transaction(statements: { text: string; parameters?: unknown[] }[]) {
      return Promise.all(statements.map(st => pool.query(st.text, st.parameters ?? [])));
    },
    async query(sql: string, params: unknown[] = []) {
      const n = sql.replace(/\s+/g, ' ').trim();

      if (n.startsWith('SELECT id AS user_id, email, name, role')) {
        const admin = admins.get(String(params[0]));
        return { rows: admin ? [admin] : [], rowCount: admin ? 1 : 0 };
      }

      if (n.startsWith('SELECT') && n.includes('FROM koinonia_events WHERE id = $1')) {
        const row = events.get(String(params[0]));
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }

      if (n.startsWith('SELECT 1 FROM koinonia_community_admins')) {
        const found = assignments.get(String(params[1])) === params[0];
        return { rows: found ? [{}] : [] };
      }

      if (n.includes('FROM koinonia_communities WHERE id = $1')) {
        return { rows: communities.has(String(params[0])) ? [{ id: params[0] }] : [] };
      }

      if (n.startsWith('UPDATE koinonia_events SET featured = false WHERE featured = true AND id <> $1')) {
        const keepId = String(params[0]);
        for (const [id, ev] of events.entries()) {
          if (id !== keepId && ev.featured) events.set(id, { ...ev, featured: false });
        }
        return { rows: [], rowCount: 1 };
      }

      if (n.startsWith('UPDATE koinonia_events SET featured = false WHERE featured = true')) {
        for (const [id, ev] of events.entries()) {
          if (ev.featured) events.set(id, { ...ev, featured: false });
        }
        return { rows: [], rowCount: 1 };
      }

      if (n.startsWith('INSERT INTO koinonia_events')) {
        const [id, title, description, event_date, event_time, location, image_key, status, featured, actor, community_id] = params as [
          string, string, string, string, string, string, string | null, EventStatus, boolean, string, string | null,
        ];
        if (featured && status !== 'published') throw new Error('koinonia_events_featured_published_check');
        const now = new Date();
        const row: MemEvent = {
          id, title, description, event_date, event_time, location, image_key, status, featured, community_id,
          created_by: actor, updated_by: actor, created_at: now, updated_at: now,
        };
        events.set(id, row);
        return { rows: [row], rowCount: 1 };
      }

      if (n.startsWith('UPDATE koinonia_events SET title = $2')) {
        const [id, title, description, event_date, event_time, location, image_key, status, requestedFeature, actor, community_id] = params as [
          string, string, string, string, string, string, string | null, EventStatus, boolean | null, string, string | null,
        ];
        const cur = events.get(id)!;
        const featured = status === 'published' && (requestedFeature ?? cur.featured);
        const row: MemEvent = {
          ...cur,
          title,
          description,
          event_date,
          event_time,
          location,
          image_key,
          status,
          featured,
          community_id,
          updated_by: actor,
          updated_at: new Date(),
        };
        events.set(id, row);
        return { rows: [row], rowCount: 1 };
      }

      if (n.startsWith('DELETE FROM koinonia_events WHERE id = $1')) {
        const existed = events.delete(String(params[0]));
        return { rows: existed ? [{ id: params[0] }] : [], rowCount: existed ? 1 : 0 };
      }

      if (n.includes("WHERE status = 'published' AND event_date >= $1")) {
        const today = String(params[0]);
        const list = [...events.values()]
          .filter(e => e.status === 'published' && e.event_date >= today)
          .sort((a, b) =>
            Number(b.featured) - Number(a.featured) ||
            a.event_date.localeCompare(b.event_date) ||
            a.event_time.localeCompare(b.event_time),
          );
        return { rows: list, rowCount: list.length };
      }

      if (n.includes('FROM koinonia_events') && n.includes('ORDER BY featured DESC')) {
        const weight = (s: EventStatus) => (s === 'published' ? 2 : s === 'draft' ? 1 : 0);
        const list = [...events.values()]
          .filter(event => !n.includes('WHERE community_id IN') || event.community_id === assignments.get(String(params[0])))
          .sort((a, b) =>
          Number(b.featured) - Number(a.featured) ||
          weight(b.status) - weight(a.status) ||
          a.event_date.localeCompare(b.event_date) ||
          a.event_time.localeCompare(b.event_time),
        );
        return { rows: list, rowCount: list.length };
      }

      throw new Error(`Unhandled SQL in events test fixture: ${n}`);
    },
  };

  const r2 = {
    async listObjects() {
      return {
        items: [...r2Objects.entries()].map(([key, meta]) => ({
          key,
          size: meta.size,
          etag: meta.etag,
          lastModified: new Date().toISOString(),
        })),
      };
    },
    async headObject(key: string) {
      return r2Objects.get(key) ?? null;
    },
    async getSignedMediaUrl(key: string) {
      return `https://r2.example.invalid/signed/${encodeURIComponent(key)}`;
    },
    async uploadStream(key: string, _stream: ReadableStream<Uint8Array>, contentType: string) {
      r2Objects.set(key, { contentType, size: 1024, etag: `etag-${key}` });
      return { size: 1024, etag: `etag-${key}` };
    },
  } as unknown as R2Storage;

  const app = createApp({
    config: {
      API_URL: 'https://api.example.invalid',
      ADMIN_URL: 'https://admin.example.invalid',
      CORS_ORIGINS: 'https://admin.example.invalid,http://localhost:8081',
      origins: ['https://admin.example.invalid', 'http://localhost:8081'],
      NEON_JWKS_URL: 'https://auth.example.invalid/.well-known/jwks.json',
      DATA_DIR: '/tmp',
      PORT: 3000,
    } as never,
    pool: pool as never,
    verifyIdentity: async () => 'mobile-1',
    r2,
    adminAuth: {
      api: {
        getSession: async () => ({ user: { id: activeAdminId } }),
        createUser: async () => ({ user: { id: 'new' } }),
      },
      handler: async () => new Response('ok'),
    } as never,
  });

  const adminReq = (path: string, init: RequestInit = {}) =>
    app.request(`/api/admin${path}`, {
      ...init,
      headers: {
        Origin: 'https://admin.example.invalid',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
    });

  return {
    app,
    adminReq,
    setAdmin: (id: string) => { activeAdminId = id; },
  };
}

test('community event permissions apply to creation, lists and direct requests', async () => {
  const { adminReq, setAdmin } = createEventsFixture();
  const create = (title: string, communityId?: string) => adminReq('/events', {
    method: 'POST',
    body: JSON.stringify({ title, description: 'Description de la rencontre.', eventDate: '2099-11-28', eventTime: '19:00', location: 'Douala', communityId, status: 'published' }),
  });
  const patch = (id: string, body: object) => adminReq('/events/' + id, { method: 'PATCH', body: JSON.stringify(body) });
  const outside = await (await create('Autre communauté', 'groupe-2')).json();
  const global = await (await create('Événement plateforme')).json();

  setAdmin('animator-1');
  assert.equal((await create('Création hors périmètre', 'groupe-2')).status, 403);
  const created = await create('Rencontre de la communauté', 'groupe-1');
  assert.equal(created.status, 201);
  const own = await created.json();
  assert.equal(own.communityId, 'groupe-1');
  const list = await (await adminReq('/events')).json();
  assert.deepEqual(list.map((event: MemEvent) => event.id), [own.id]);
  for (const event of [outside, global]) {
    assert.equal((await adminReq('/events/' + event.id + '/image')).status, 403);
    assert.equal((await patch(event.id, { title: 'Changement interdit' })).status, 403);
  }
  assert.equal((await patch(own.id, { title: 'Rencontre modifiée' })).status, 200);
  assert.equal((await patch(own.id, { communityId: 'groupe-2' })).status, 403);
  assert.equal((await patch(own.id, { featured: true })).status, 403);
  assert.equal((await patch(own.id, { featured: false })).status, 403);
  assert.equal((await adminReq('/events/' + own.id, { method: 'DELETE' })).status, 403);

  setAdmin('comm-admin-1');
  assert.equal((await adminReq('/events/' + outside.id, { method: 'DELETE' })).status, 403);
  assert.equal((await adminReq('/events/' + own.id, { method: 'DELETE' })).status, 200);
});

test('Events lifecycle: permissions, R2 posters, single featured invariant, edit, archive, restore, delete, and mobile feed', async () => {
  const { app, adminReq, setAdmin } = createEventsFixture();

  // breakfast_editor n'a pas accès aux événements
  setAdmin('editor-1');
  assert.equal((await adminReq('/events')).status, 403);

  // Les opérateurs communautaires ne peuvent pas créer d’événement global.
  setAdmin('comm-admin-1');
  const globalAttempt = await adminReq('/events', {
    method: 'POST',
    body: JSON.stringify({ title: 'Événement global', description: 'Réunion.', eventDate: '2099-11-28', eventTime: '19:00', location: 'Douala' }),
  });
  assert.equal(globalAttempt.status, 403);

  setAdmin('admin-1');
  const invalidDate = await adminReq('/events', {
    method: 'POST',
    body: JSON.stringify({
      title: 'Date invalide',
      description: 'Test',
      eventDate: '2026-02-30',
      eventTime: '19:00',
      location: 'Douala',
    }),
  });
  assert.equal(invalidDate.status, 400);

  // Création d'un brouillon avec affiche R2
  const draftRes = await adminReq('/events', {
    method: 'POST',
    body: JSON.stringify({
      title: 'Veillée Fraternelle',
      description: 'Temps de prière et intercession.',
      eventDate: '2099-11-28',
      eventTime: '20:30',
      location: 'Douala · Bonanjo',
      image: 'library/affiche-veillee.jpg',
      status: 'draft',
    }),
  });
  assert.equal(draftRes.status, 201);
  const evt1 = await draftRes.json() as { id: string; status: string; featured: boolean; hasImage: boolean; imageUrl: string };
  assert.equal(evt1.status, 'draft');
  assert.equal(evt1.featured, false);
  assert.equal(evt1.hasImage, true);

  // Impossible de mettre un brouillon à la une
  const cannotFeatureDraft = await adminReq(`/events/${evt1.id}/feature`, {
    method: 'POST',
    body: JSON.stringify({ featured: true }),
  });
  assert.equal(cannotFeatureDraft.status, 400);

  // Un brouillon reste invisible côté mobile (liste + image)
  assert.deepEqual(await (await app.request('/api/events')).json(), []);
  assert.equal((await app.request(`/api/events/${evt1.id}/image`)).status, 404);

  // Publication + mise à la une
  const publishRes = await adminReq(`/events/${evt1.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'published', featured: true, title: 'Veillée de Prière' }),
  });
  assert.equal(publishRes.status, 200);
  const evt1Published = await publishRes.json() as { title: string; featured: boolean; status: string };
  assert.equal(evt1Published.title, 'Veillée de Prière');
  assert.equal(evt1Published.status, 'published');
  assert.equal(evt1Published.featured, true);

  // Affiche servie sur mobile (HEAD & GET)
  const headMobileImg = await app.request(`/api/events/${evt1.id}/image`, { method: 'HEAD' });
  assert.equal(headMobileImg.status, 200);
  assert.equal(headMobileImg.headers.get('Content-Type'), 'image/jpeg');
  const getMobileImg = await app.request(`/api/events/${evt1.id}/image`);
  assert.equal(getMobileImg.status, 302);
  assert.match(getMobileImg.headers.get('Location') ?? '', /affiche-veillee\.jpg/);

  // Création d'un second événement publié et mis à la une -> remplace automatiquement le premier
  setAdmin('admin-1');
  const secondRes = await adminReq('/events', {
    method: 'POST',
    body: JSON.stringify({
      title: 'Conférence Annuelle',
      description: 'Grande rencontre communautaire.',
      eventDate: '2099-12-12',
      eventTime: '15:00',
      location: 'En ligne · Zoom',
      image: 'library/affiche-conference.png',
      status: 'published',
      featured: true,
    }),
  });
  assert.equal(secondRes.status, 201);
  const evt2 = await secondRes.json() as { id: string; featured: boolean };
  assert.equal(evt2.featured, true);

  // Événement passé exclu du flux mobile
  await adminReq('/events', {
    method: 'POST',
    body: JSON.stringify({
      title: 'Rencontre passée',
      description: 'Déjà terminée.',
      eventDate: '2020-01-10',
      eventTime: '10:00',
      location: 'Douala',
      status: 'published',
    }),
  });

  const adminAll = await (await adminReq('/events')).json() as Array<{ id: string; featured: boolean }>;
  assert.equal(adminAll.find(e => e.id === evt1.id)?.featured, false);
  assert.equal(adminAll.find(e => e.id === evt2.id)?.featured, true);

  const mobileFeed = await (await app.request('/api/events')).json() as Array<{ id: string; featured: boolean }>;
  assert.deepEqual(mobileFeed.map(e => [e.id, e.featured]), [
    [evt2.id, true],
    [evt1.id, false],
  ]);

  // Archivage -> retire de la une et cache du mobile
  const archived = await (await adminReq(`/events/${evt2.id}/archive`, {
    method: 'POST',
    body: JSON.stringify({}),
  })).json() as { status: string; featured: boolean };
  assert.equal(archived.status, 'archived');
  assert.equal(archived.featured, false);

  const mobileAfterArchive = await (await app.request('/api/events')).json() as Array<{ id: string }>;
  assert.deepEqual(mobileAfterArchive.map(e => e.id), [evt1.id]);

  // Restauration en brouillon + retrait image + suppression définitive
  const restored = await (await adminReq(`/events/${evt2.id}/restore`, {
    method: 'POST',
    body: JSON.stringify({ status: 'draft' }),
  })).json() as { status: string };
  assert.equal(restored.status, 'draft');

  const clearedImage = await (await adminReq(`/events/${evt1.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ image: null }),
  })).json() as { hasImage: boolean; imageUrl?: string };
  assert.equal(clearedImage.hasImage, false);
  assert.equal(clearedImage.imageUrl, undefined);

  const delRes = await adminReq(`/events/${evt2.id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  const afterDel = await (await adminReq('/events')).json() as Array<{ id: string }>;
  assert.ok(!afterDel.some(e => e.id === evt2.id));
});
