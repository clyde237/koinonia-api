import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import type { AdminRole } from '../src/admin.js';
import type { R2Storage } from '../src/r2.js';

function createFolderApiFixture(role: AdminRole = 'breakfast_editor') {
  const folders = new Map<string, { id: string; name: string; parent_id: string | null; created_by: string | null; created_at: Date; updated_at: Date }>();
  const placements = new Map<string, { media_key: string; folder_id: string; updated_by: string | null; updated_at: Date }>();
  const jobs = new Map<string, { id: string; kind: string; filename: string; status: string; stage_label: string; progress: number; media_key: string | null; audio_key: string | null; thumbnail_key: string | null; duration_seconds: number; original_bytes: number; compressed_bytes: number; error_message: string | null; folder_id: string | null; created_by: string | null; created_at: Date; updated_at: Date }>();
  const r2Objects = new Map<string, { bytes: Buffer; contentType: string; modifiedAt: string }>();
  const deletedR2Keys: string[] = [];

  const admin = {
    user_id: 'admin-folder-1',
    email: 'admin@example.invalid',
    name: 'Éditeur Médiathèque',
    role,
    active: true,
    must_change_password: false,
  };

  function runSql(sql: string, params: unknown[] = []) {
    const q = sql.replace(/\s+/g, ' ').trim();
    if (q.startsWith('SELECT id AS user_id, email, name, role')) {
      return { rows: [admin], rowCount: 1 };
    }
    if (q.startsWith('SELECT id, name, parent_id, created_at, updated_at FROM koinonia_media_folders')) {
      const sorted = [...folders.values()].sort((a, b) => a.name.localeCompare(b.name, 'fr'));
      return { rows: sorted, rowCount: sorted.length };
    }
    if (q.startsWith('SELECT id FROM koinonia_media_folders WHERE id = $1')) {
      const f = folders.get(String(params[0]));
      return { rows: f ? [{ id: f.id }] : [], rowCount: f ? 1 : 0 };
    }
    if (q.startsWith('SELECT media_key, folder_id FROM koinonia_media_folder_items')) {
      const rows = [...placements.values()].map(entry => ({ media_key: entry.media_key, folder_id: entry.folder_id }));
      return { rows, rowCount: rows.length };
    }
    if (q.startsWith('INSERT INTO koinonia_media_folders')) {
      const [id, name, parentId, createdBy] = params as [string, string, string | null, string | null];
      const now = new Date();
      const row = { id, name, parent_id: parentId ?? null, created_by: createdBy ?? null, created_at: now, updated_at: now };
      folders.set(id, row);
      return { rows: [row], rowCount: 1 };
    }
    if (q.startsWith('UPDATE koinonia_media_folders SET name = $2, parent_id = $3')) {
      const [id, name, parentId] = params as [string, string, string | null];
      const current = folders.get(id);
      if (!current) return { rows: [], rowCount: 0 };
      const updated = { ...current, name, parent_id: parentId ?? null, updated_at: new Date() };
      folders.set(id, updated);
      return { rows: [updated], rowCount: 1 };
    }
    if (q.startsWith('UPDATE koinonia_media_folders SET parent_id = $2')) {
      const [oldParentId, nextParentId] = params as [string, string | null];
      for (const [id, row] of folders.entries()) {
        if (row.parent_id === oldParentId) {
          folders.set(id, { ...row, parent_id: nextParentId ?? null, updated_at: new Date() });
        }
      }
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('UPDATE koinonia_media_folder_items SET folder_id = $2')) {
      const [oldFolderId, nextFolderId] = params as [string, string];
      for (const [key, entry] of placements.entries()) {
        if (entry.folder_id === oldFolderId) {
          placements.set(key, { ...entry, folder_id: nextFolderId, updated_at: new Date() });
        }
      }
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('DELETE FROM koinonia_media_folder_items WHERE folder_id = $1')) {
      const [folderId] = params as [string];
      for (const [key, entry] of placements.entries()) {
        if (entry.folder_id === folderId) placements.delete(key);
      }
      return { rows: [], rowCount: 1 };
    }
    if (q.startsWith('DELETE FROM koinonia_media_folders WHERE id = $1')) {
      const [folderId] = params as [string];
      const existed = folders.delete(folderId);
      return { rows: [], rowCount: existed ? 1 : 0 };
    }
    if (q.startsWith('DELETE FROM koinonia_media_folder_items WHERE media_key = ANY')) {
      const [keys] = params as [string[]];
      for (const key of keys) placements.delete(key);
      return { rows: [], rowCount: keys.length };
    }
    if (q.startsWith('INSERT INTO koinonia_media_folder_items')) {
      const [keys, folderId, updatedBy] = params as [string[], string, string | null];
      const now = new Date();
      for (const key of keys) {
        placements.set(key, { media_key: key, folder_id: folderId, updated_by: updatedBy, updated_at: now });
      }
      return { rows: [], rowCount: keys.length };
    }
    if (q.startsWith('INSERT INTO koinonia_media_jobs')) {
      const [id, kind, filename, status, stage_label, progress, original_bytes, created_by] = params as [
        string, string, string, string, string, number, number, string | null,
      ];
      const now = new Date();
      const row = {
        id, kind, filename, status, stage_label, progress,
        media_key: null, audio_key: null, thumbnail_key: null,
        duration_seconds: 0, original_bytes, compressed_bytes: 0,
        error_message: null, folder_id: null, created_by, created_at: now, updated_at: now,
      };
      jobs.set(id, row);
      return { rows: [row], rowCount: 1 };
    }
    if (q.startsWith('UPDATE koinonia_media_jobs SET folder_id = $2')) {
      const [jobId, folderId] = params as [string, string];
      const row = jobs.get(jobId);
      if (row) {
        row.folder_id = folderId;
        row.updated_at = new Date();
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (q.startsWith('SELECT folder_id FROM koinonia_media_jobs WHERE id = $1')) {
      const row = jobs.get(String(params[0]));
      return { rows: row ? [{ folder_id: row.folder_id }] : [], rowCount: row ? 1 : 0 };
    }
    if (q.startsWith('UPDATE koinonia_media_jobs SET status =')) {
      const [id, status, stageLabel, progress, mediaKey, audioKey, thumbnailKey, durationSeconds, originalBytes, compressedBytes, errorMessage] = params as [
        string, string, string, number, string | null, string | null, string | null, number | null, number | null, number | null, string | null,
      ];
      const row = jobs.get(id);
      if (!row) return { rows: [], rowCount: 0 };
      const updated = {
        ...row,
        status,
        stage_label: stageLabel,
        progress,
        media_key: mediaKey ?? row.media_key,
        audio_key: audioKey ?? row.audio_key,
        thumbnail_key: thumbnailKey ?? row.thumbnail_key,
        duration_seconds: durationSeconds ?? row.duration_seconds,
        original_bytes: originalBytes ?? row.original_bytes,
        compressed_bytes: compressedBytes ?? row.compressed_bytes,
        error_message: errorMessage ?? row.error_message,
        updated_at: new Date(),
      };
      jobs.set(id, updated);
      return { rows: [updated], rowCount: 1 };
    }
    if (q.startsWith('SELECT id, kind, filename, status')) {
      const row = jobs.get(String(params[0]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    return { rows: [], rowCount: 0 };
  }

  const pool = {
    async query(sql: string, params: unknown[] = []) {
      return runSql(sql, params);
    },
    async transaction(statements: { text: string; parameters?: unknown[] }[]) {
      return statements.map(st => runSql(st.text, st.parameters ?? []));
    },
  } as unknown as Parameters<typeof createApp>[0]['pool'];

  const r2: R2Storage = {
    bucket: 'test-media-bucket',
    async uploadFile() {
      throw new Error('unused');
    },
    async uploadBuffer(key, body, contentType) {
      const bytes = Buffer.from(body);
      r2Objects.set(key, { bytes, contentType, modifiedAt: '2026-12-08T10:00:00.000Z' });
      return { key, size: bytes.length };
    },
    async deleteKeys(keys) {
      deletedR2Keys.push(...keys);
      for (const k of keys) r2Objects.delete(k);
    },
    async downloadFile() {},
    async headObject(key) {
      const item = r2Objects.get(key);
      return item ? { key, size: item.bytes.length, contentType: item.contentType, modifiedAt: item.modifiedAt } : undefined;
    },
    async listObjects() {
      const items = [...r2Objects.entries()].map(([key, item]) => ({
        key,
        size: item.bytes.length,
        contentType: item.contentType,
        modifiedAt: item.modifiedAt,
      }));
      return { items, nextCursor: undefined };
    },
    async getSignedMediaUrl(key) {
      return `https://signed.example.invalid/${encodeURIComponent(key)}`;
    },
    async readText() {
      return undefined;
    },
    async getUsageStats() {
      let totalBytes = 0;
      for (const obj of r2Objects.values()) totalBytes += obj.bytes.length;
      return {
        configured: true,
        bucket: 'test-media-bucket',
        totalBytes,
        objectCount: r2Objects.size,
        quotaBytes: 10 * 1024 * 1024 * 1024,
      };
    },
  };

  const config = {
    origins: ['http://localhost:5173', 'http://localhost:8081'],
    API_URL: 'http://localhost:3000',
    NODE_ENV: 'test',
    DATA_DIR: '/tmp',
  } as unknown as Config;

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

  const app = createApp({
    config,
    pool,
    verifyIdentity: async () => 'mobile-user',
    adminAuth,
    r2,
    zernioClient: null,
  });

  return { app, r2Objects, folders, placements, deletedR2Keys };
}

test('Media folders support nested creation, cycle prevention, moving items, auto-placement on upload, and non-destructive deletion', async () => {
  const { app, r2Objects, deletedR2Keys } = createFolderApiFixture('breakfast_editor');
  const headers = { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' };

  const existingImage = 'library/images/culte-matin.jpg';
  const existingPdf = 'library/pdf/etude.pdf';
  r2Objects.set(existingImage, { bytes: Buffer.from([255, 216, 255, 224]), contentType: 'image/jpeg', modifiedAt: '2026-12-08T08:00:00.000Z' });
  r2Objects.set(existingPdf, { bytes: Buffer.from('%PDF-1.7'), contentType: 'application/pdf', modifiedAt: '2026-12-08T08:05:00.000Z' });

  // 1. Existing unclassified items stay naturally at root (folderId: null)
  const initialList = await (await app.request('/api/admin/media')).json();
  assert.deepEqual(initialList.folders, []);
  assert.equal(initialList.items.length, 2);
  assert.ok(initialList.items.every((item: { folderId: string | null }) => item.folderId === null));

  // 2. Create parent & nested subfolder + prevent sibling duplicate (409)
  const parentRes = await app.request('/api/admin/media/folders', {
    method: 'POST', headers, body: JSON.stringify({ name: 'Cultes Décembre' }),
  });
  assert.equal(parentRes.status, 201);
  const { folder: parent } = await parentRes.json();

  const dupRes = await app.request('/api/admin/media/folders', {
    method: 'POST', headers, body: JSON.stringify({ name: 'cultes décembre' }),
  });
  assert.equal(dupRes.status, 409);

  const childRes = await app.request('/api/admin/media/folders', {
    method: 'POST', headers, body: JSON.stringify({ name: 'Affiches Dimanche', parentId: parent.id }),
  });
  assert.equal(childRes.status, 201);
  const { folder: child } = await childRes.json();
  assert.equal(child.parentId, parent.id);

  // 3. Prevent cycle when moving parent inside its child or itself
  const selfCycle = await app.request(`/api/admin/media/folders/${parent.id}`, {
    method: 'PATCH', headers, body: JSON.stringify({ parentId: parent.id }),
  });
  assert.equal(selfCycle.status, 400);

  const descendantCycle = await app.request(`/api/admin/media/folders/${parent.id}`, {
    method: 'PATCH', headers, body: JSON.stringify({ parentId: child.id }),
  });
  assert.equal(descendantCycle.status, 400);

  // 4. Move existing files into subfolder, then list verifies folderId placement without altering R2 keys
  const moveRes = await app.request('/api/admin/media/move', {
    method: 'POST', headers, body: JSON.stringify({ keys: [existingImage, existingPdf], folderId: child.id }),
  });
  assert.equal(moveRes.status, 200);
  const listAfterMove = await (await app.request('/api/admin/media')).json();
  assert.equal(listAfterMove.folders.length, 2);
  assert.equal(listAfterMove.items.find((i: { key: string }) => i.key === existingImage)?.folderId, child.id);

  // 5. Async upload reserved with folderId places completed media directly in target folder
  const reserveRes = await app.request('/api/admin/media/jobs', {
    method: 'POST', headers, body: JSON.stringify({ filename: 'banniere.jpg', kind: 'image', folderId: child.id }),
  });
  assert.equal(reserveRes.status, 201);
  const { job } = await reserveRes.json();

  const uploadRes = await app.request(
    `/api/admin/media?${new URLSearchParams({ filename: 'banniere.jpg', kind: 'image', async: '1', jobId: job.id })}`,
    {
      method: 'POST',
      headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array([255, 216, 255, 224]),
    },
  );
  assert.equal(uploadRes.status, 202);
  const uploadedBody = await uploadRes.json();
  const uploadedKey = uploadedBody.job.item.key;
  const listAfterUpload = await (await app.request('/api/admin/media')).json();
  assert.equal(listAfterUpload.items.find((i: { key: string }) => i.key === uploadedKey)?.folderId, child.id);

  // 6. Deleting intermediate folder reparents its files to parent folder, then deleting parent returns items to root, keeping ALL R2 objects intact
  const delChild = await app.request(`/api/admin/media/folders/${child.id}`, {
    method: 'DELETE', headers: { Origin: 'http://localhost:5173' },
  });
  assert.equal(delChild.status, 200);
  assert.deepEqual(await delChild.json(), { deletedId: child.id, movedToParentId: parent.id });

  const listAfterDelChild = await (await app.request('/api/admin/media')).json();
  assert.equal(listAfterDelChild.items.find((i: { key: string }) => i.key === existingImage)?.folderId, parent.id);
  assert.equal(listAfterDelChild.items.find((i: { key: string }) => i.key === uploadedKey)?.folderId, parent.id);

  const delParent = await app.request(`/api/admin/media/folders/${parent.id}`, {
    method: 'DELETE', headers: { Origin: 'http://localhost:5173' },
  });
  assert.equal(delParent.status, 200);
  assert.deepEqual(await delParent.json(), { deletedId: parent.id, movedToParentId: null });

  const listAfterDelParent = await (await app.request('/api/admin/media')).json();
  assert.equal(listAfterDelParent.folders.length, 0);
  assert.ok(listAfterDelParent.items.every((i: { folderId: string | null }) => i.folderId === null));
  assert.equal(deletedR2Keys.length, 0);
  assert.equal(r2Objects.size, 3);
});

test('Community roles can browse image folders read-only but cannot create, rename, delete or move folders', async () => {
  const { app, r2Objects, folders } = createFolderApiFixture('community_admin');
  folders.set('f-events', {
    id: 'f-events',
    name: 'Affiches',
    parent_id: null,
    created_by: 'admin-1',
    created_at: new Date(),
    updated_at: new Date(),
  });
  r2Objects.set('library/images/poster.jpg', { bytes: Buffer.from([255, 216, 255, 224]), contentType: 'image/jpeg', modifiedAt: '2026-12-08T08:00:00.000Z' });
  r2Objects.set('library/pdf/notes.pdf', { bytes: Buffer.from('%PDF-1.7'), contentType: 'application/pdf', modifiedAt: '2026-12-08T08:00:00.000Z' });

  const getRes = await app.request('/api/admin/media');
  assert.equal(getRes.status, 200);
  const payload = await getRes.json();
  assert.equal(payload.folders.length, 1);
  assert.equal(payload.items.length, 1);
  assert.equal(payload.items[0].kind, 'image');

  const headers = { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' };
  assert.equal((await app.request('/api/admin/media/folders', { method: 'POST', headers, body: JSON.stringify({ name: 'Interdit' }) })).status, 403);
  assert.equal((await app.request('/api/admin/media/folders/f-events', { method: 'PATCH', headers, body: JSON.stringify({ name: 'Renommé' }) })).status, 403);
  assert.equal((await app.request('/api/admin/media/folders/f-events', { method: 'DELETE', headers })).status, 403);
  assert.equal((await app.request('/api/admin/media/move?kind=image', {
    method: 'POST', headers, body: JSON.stringify({ keys: ['library/images/poster.jpg'], folderId: 'f-events' }),
  })).status, 403);
});
