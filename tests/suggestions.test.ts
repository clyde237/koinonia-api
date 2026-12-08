import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import type { Admin } from '../src/admin.js';
import { libraryItem } from '../src/media-library.js';
import type { R2Storage } from '../src/r2.js';
import type { DbSuggestionRow, SuggestionKind, SuggestionStatus, SuggestionTarget } from '../src/suggestions-repository.js';

const PNG_HEADER = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);

function createSuggestionsFixture() {
  const admins = new Map<string, Admin>([
    ['admin-1', { user_id: 'admin-1', email: 'admin@example.invalid', name: 'Admin Principal', role: 'administrator', active: true, must_change_password: false }],
    ['editor-1', { user_id: 'editor-1', email: 'editor@example.invalid', name: 'Éditeur Breakfast', role: 'breakfast_editor', active: true, must_change_password: false }],
    ['comm-1', { user_id: 'comm-1', email: 'comm@example.invalid', name: 'Admin Comm', role: 'community_admin', active: true, must_change_password: false }],
  ]);

  const rows = new Map<string, DbSuggestionRow>();
  const r2Objects = new Map<string, { contentType: string; size: number; bytes: Uint8Array }>();
  let activeAdminId = 'admin-1';

  const pool = {
    async query(sql: string, params: unknown[] = []) {
      const n = sql.replace(/\s+/g, ' ').trim();

      if (n.startsWith('SELECT id AS user_id, email, name, role')) {
        const admin = admins.get(String(params[0]));
        return { rows: admin ? [admin] : [], rowCount: admin ? 1 : 0 };
      }

      if (n.startsWith('INSERT INTO koinonia_suggestions')) {
        const [id, reference_code, target, kind, description, proposed_solution, image_key] = params as [
          string, string, SuggestionTarget, SuggestionKind, string, string, string | null,
        ];
        const row: DbSuggestionRow = {
          id,
          reference_code,
          target,
          kind,
          description,
          proposed_solution,
          image_key,
          status: 'pending',
          created_at: new Date(),
          resolved_at: null,
          resolved_by: null,
        };
        rows.set(id, row);
        return { rows: [row], rowCount: 1 };
      }

      if (n.includes('FROM koinonia_suggestions ORDER BY')) {
        const list = [...rows.values()].sort((a, b) => {
          const sa = a.status === 'pending' ? 0 : 1;
          const sb = b.status === 'pending' ? 0 : 1;
          return sa - sb || new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
        });
        return { rows: list, rowCount: list.length };
      }

      if (n.startsWith('SELECT') && n.includes('FROM koinonia_suggestions WHERE id = $1')) {
        const row = rows.get(String(params[0]));
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }

      if (n.startsWith("UPDATE koinonia_suggestions SET status = 'done'")) {
        const id = String(params[0]);
        const actor = String(params[1]);
        const cur = rows.get(id);
        if (!cur) return { rows: [], rowCount: 0 };
        const updated: DbSuggestionRow = {
          ...cur,
          status: 'done',
          resolved_at: cur.resolved_at ?? new Date(),
          resolved_by: actor,
        };
        rows.set(id, updated);
        return { rows: [updated], rowCount: 1 };
      }

      if (n.startsWith("UPDATE koinonia_suggestions SET status = 'pending'")) {
        const id = String(params[0]);
        const cur = rows.get(id);
        if (!cur) return { rows: [], rowCount: 0 };
        const updated: DbSuggestionRow = {
          ...cur,
          status: 'pending',
          resolved_at: null,
          resolved_by: null,
        };
        rows.set(id, updated);
        return { rows: [updated], rowCount: 1 };
      }

      if (n.startsWith('DELETE FROM koinonia_suggestions WHERE id = $1')) {
        const existed = rows.delete(String(params[0]));
        return { rows: existed ? [{ id: params[0] }] : [], rowCount: existed ? 1 : 0 };
      }

      throw new Error(`Unhandled SQL in suggestions test: ${n}`);
    },
  };

  const r2 = {
    async uploadBuffer(key: string, body: Buffer | Uint8Array, contentType: string) {
      r2Objects.set(key, { contentType, size: body.byteLength, bytes: new Uint8Array(body) });
      return { key, size: body.byteLength };
    },
    async headObject(key: string) {
      const obj = r2Objects.get(key);
      return obj ? { contentType: obj.contentType, size: obj.size, etag: `etag-${key}` } : null;
    },
    async getSignedMediaUrl(key: string) {
      return `https://r2.example.invalid/signed/${encodeURIComponent(key)}`;
    },
    async deleteKeys(keys: (string | null | undefined)[]) {
      for (const k of keys) {
        if (k) r2Objects.delete(k);
      }
    },
  } as unknown as R2Storage;

  const app = createApp({
    config: {
      API_URL: 'https://api.example.invalid',
      ADMIN_URL: 'https://admin.example.invalid',
      CORS_ORIGINS: 'https://admin.example.invalid',
      origins: ['https://admin.example.invalid'],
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

  return {
    app,
    rows,
    r2Objects,
    setAdmin(id: string) { activeAdminId = id; },
    adminReq(path: string, init: RequestInit = {}) {
      return app.request(`/api/admin/suggestions${path}`, {
        ...init,
        headers: {
          Origin: 'https://admin.example.invalid',
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
          ...(init.headers ?? {}),
        },
      });
    },
  };
}

test('public suggestions portal submits text or R2 screenshot, excludes images from media library, and restricts management to admins', async () => {
  const { app, r2Objects, setAdmin, adminReq } = createSuggestionsFixture();

  // 1. Rejette une origine inconnue ou une description trop courte
  const badOrigin = await app.request('/api/suggestions', {
    method: 'POST',
    headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'app', kind: 'bug', description: 'Bug affichage accueil' }),
  });
  assert.equal(badOrigin.status, 403);

  const shortRes = await app.request('/api/suggestions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'app', kind: 'bug', description: 'Non' }),
  });
  assert.equal(shortRes.status, 400);

  // 2. Envoi JSON sans image
  const jsonRes = await app.request('/api/suggestions', {
    method: 'POST',
    headers: { Origin: 'https://admin.example.invalid', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      target: 'admin',
      kind: 'improvement',
      description: 'Ajouter un raccourci pour prévisualiser la notification.',
      proposedSolution: 'Ajouter un bouton dans la barre du haut.',
    }),
  });
  assert.equal(jsonRes.status, 201);
  const receipt1 = await jsonRes.json() as { id: string; referenceCode: string; hasImage: boolean; status: SuggestionStatus };
  assert.match(receipt1.referenceCode, /^SUG-[0-9A-F]{6}$/);
  assert.equal(receipt1.hasImage, false);
  assert.equal(receipt1.status, 'pending');

  // 3. Rejette un fichier falsifié qui n'est pas une vraie image
  const fakeForm = new FormData();
  fakeForm.set('target', 'app');
  fakeForm.set('kind', 'bug');
  fakeForm.set('description', 'Bouton lecture ne répond pas.');
  fakeForm.set('image', new File([Buffer.from('not-an-image')], 'capture.png', { type: 'image/png' }));
  const fakeRes = await app.request('/api/suggestions', { method: 'POST', body: fakeForm });
  assert.equal(fakeRes.status, 400);

  // 4. Envoi multipart valide avec image PNG stockée sur R2
  const validForm = new FormData();
  validForm.set('target', 'app');
  validForm.set('kind', 'bug');
  validForm.set('description', 'L’écran vidéo reste noir quelques secondes.');
  validForm.set('image', new File([PNG_HEADER], 'bug.png', { type: 'image/png' }));
  const multipartRes = await app.request('/api/suggestions', { method: 'POST', body: validForm });
  assert.equal(multipartRes.status, 201);
  const receipt2 = await multipartRes.json() as { id: string; hasImage: boolean };
  assert.equal(receipt2.hasImage, true);
  assert.equal(r2Objects.size, 1);

  const [storedKey] = [...r2Objects.keys()];
  assert.match(storedKey, /^suggestions\//);
  assert.equal(libraryItem({ key: storedKey, size: PNG_HEADER.byteLength }), undefined);

  // 5. Accès refusé aux rôles non administrateurs (breakfast_editor, community_admin)
  setAdmin('editor-1');
  assert.equal((await adminReq('')).status, 403);
  setAdmin('comm-1');
  assert.equal((await adminReq('')).status, 403);

  // 6. Administrateur : liste, détail, image privée, marquer comme fait -> archives -> réouvrir -> supprimer (et nettoyage R2)
  setAdmin('admin-1');
  const listRes = await adminReq('');
  assert.equal(listRes.status, 200);
  const list = await listRes.json() as { id: string; status: string; imageUrl?: string }[];
  assert.equal(list.length, 2);

  const imgRes = await adminReq(`/${receipt2.id}/image`);
  assert.equal(imgRes.status, 302);
  assert.equal(imgRes.headers.get('cache-control'), 'no-store');

  const doneRes = await adminReq(`/${receipt2.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'done' }),
  });
  assert.equal(doneRes.status, 200);
  const doneBody = await doneRes.json() as { status: string; resolvedAt?: string; resolvedBy?: string };
  assert.equal(doneBody.status, 'done');
  assert.ok(doneBody.resolvedAt);
  assert.equal(doneBody.resolvedBy, 'admin-1');

  const reopenRes = await adminReq(`/${receipt2.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'pending' }),
  });
  assert.equal(reopenRes.status, 200);
  const reopenBody = await reopenRes.json() as { status: string; resolvedAt?: string };
  assert.equal(reopenBody.status, 'pending');
  assert.equal(reopenBody.resolvedAt, undefined);

  const delRes = await adminReq(`/${receipt2.id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.equal(r2Objects.size, 0);
  assert.equal((await adminReq(`/${receipt2.id}`)).status, 404);
});

test('public suggestions rate limiter blocks excessive bursts from the same IP', async () => {
  const { app } = createSuggestionsFixture();
  for (let i = 0; i < 15; i++) {
    const res = await app.request('/api/suggestions', {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.42', 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'other', kind: 'improvement', description: `Suggestion valide numéro ${i + 1}` }),
    });
    assert.equal(res.status, 201);
  }
  const blocked = await app.request('/api/suggestions', {
    method: 'POST',
    headers: { 'x-forwarded-for': '203.0.113.42', 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'other', kind: 'improvement', description: 'Envoi de trop' }),
  });
  assert.equal(blocked.status, 429);
});
