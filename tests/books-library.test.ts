import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from '../src/app.js';
import type { Admin } from '../src/admin.js';
import type { BookAccessType, BookStatus } from '../src/books-repository.js';
import { libraryItem } from '../src/media-library.js';
import type { R2Storage } from '../src/r2.js';

type MemBook = {
  id: string;
  title: string;
  author: string;
  description: string;
  access_type: BookAccessType;
  price_fcfa: number;
  status: BookStatus;
  pdf_key: string | null;
  cover_key: string | null;
  page_count: number;
  text_pages: string[];
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
};

function minimalPdfBytes(text = 'Chapitre 1 : Marcher par la foi.'): Buffer {
  const escaped = text.replace(/[()\\]/g, '\\$&');
  const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
  const objects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n',
    `4 0 obj << /Length ${Buffer.byteLength(stream)} >> stream\n${stream}\nendstream endobj\n`,
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out));
    out += obj;
  }
  const xrefOffset = Buffer.byteLength(out);
  out += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer << /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, 'ascii');
}

function createLibraryFixture() {
  const admins = new Map<string, Admin>([
    ['admin-1', { user_id: 'admin-1', email: 'admin@example.invalid', name: 'Pasteur Admin', role: 'administrator', active: true, must_change_password: false }],
  ]);

  const categories = new Map<string, { id: string; name: string; slug: string }>([
    ['cat-foi', { id: 'cat-foi', name: 'Foi', slug: 'foi' }],
    ['cat-priere', { id: 'cat-priere', name: 'Prière', slug: 'priere' }],
  ]);
  const books = new Map<string, MemBook>();
  const bookCategoryLinks = new Map<string, Set<string>>();
  const purchases = new Map<string, {
    book_id: string;
    user_id: string;
    status: 'paid' | 'revoked';
    granted_by: string | null;
    reference: string | null;
    paid_at: Date;
  }>();
  const profiles = new Map<string, { user_id: string; display_name: string; email: string }>([
    ['user-1', { user_id: 'user-1', display_name: 'Jean Testeur', email: 'jean@example.com' }],
    ['user-2', { user_id: 'user-2', display_name: 'Marie Lectrice', email: 'marie@example.com' }],
  ]);

  const r2Objects = new Map<string, { body: Buffer; contentType: string }>();

  const r2 = {
    bucket: 'test-bucket',
    async uploadBuffer(key: string, body: Buffer | Uint8Array, contentType: string) {
      const buf = Buffer.from(body);
      r2Objects.set(key, { body: buf, contentType });
      return { key, size: buf.byteLength };
    },
    async headObject(key: string) {
      const obj = r2Objects.get(key);
      return obj ? { size: obj.body.byteLength, contentType: obj.contentType } : null;
    },
    async getSignedMediaUrl(key: string) {
      return `https://r2.example.invalid/${key}`;
    },
    async deleteKeys(keys: (string | null | undefined)[]) {
      for (const k of keys) {
        if (k) r2Objects.delete(k);
      }
    },
  } as unknown as R2Storage;

  const attachMeta = (book: MemBook, userId?: string | null) => {
    const catIds = [...(bookCategoryLinks.get(book.id) ?? [])];
    const cats = catIds
      .map(id => categories.get(id))
      .filter((c): c is { id: string; name: string; slug: string } => Boolean(c));
    const purchaseCount = [...purchases.values()].filter(p => p.book_id === book.id && p.status === 'paid').length;
    const isPurchased = userId
      ? purchases.get(`${book.id}:${userId}`)?.status === 'paid'
      : false;
    return {
      ...book,
      categories: cats,
      purchase_count: purchaseCount,
      is_purchased: isPurchased,
    };
  };

  const pool = {
    async query(sql: string, params: unknown[] = []) {
      const n = sql.replace(/\s+/g, ' ').trim();

      if (n.startsWith('SELECT id AS user_id, email, name, role')) {
        const admin = admins.get(String(params[0]));
        return { rows: admin ? [admin] : [], rowCount: admin ? 1 : 0 };
      }

      if (n.startsWith('SELECT id, name, slug FROM koinonia_book_categories ORDER BY name ASC')) {
        return { rows: [...categories.values()].sort((a, b) => a.name.localeCompare(b.name)) };
      }

      if (n.startsWith('SELECT id, name, slug FROM koinonia_book_categories WHERE slug = $1')) {
        const found = [...categories.values()].find(c => c.slug === params[0]);
        return { rows: found ? [found] : [] };
      }

      if (n.startsWith('INSERT INTO koinonia_book_categories')) {
        const [id, name, slug] = params as [string, string, string];
        const existing = [...categories.values()].find(c => c.slug === slug);
        const row = existing ?? { id, name, slug };
        categories.set(row.id, row);
        return { rows: [row] };
      }

      if (n.startsWith('INSERT INTO koinonia_books')) {
        const [
          id, title, author, description, access_type, price_fcfa, status,
          pdf_key, cover_key, page_count, text_pages_json, created_by,
        ] = params as [
          string, string, string, string, BookAccessType, number, BookStatus,
          string | null, string | null, number, string, string | null,
        ];
        const now = new Date();
        books.set(id, {
          id,
          title,
          author,
          description,
          access_type,
          price_fcfa,
          status,
          pdf_key,
          cover_key,
          page_count,
          text_pages: JSON.parse(text_pages_json) as string[],
          created_by,
          created_at: now,
          updated_at: now,
        });
        return { rows: [], rowCount: 1 };
      }

      if (n.startsWith('DELETE FROM koinonia_book_category_links WHERE book_id = $1')) {
        bookCategoryLinks.delete(String(params[0]));
        return { rows: [] };
      }

      if (n.startsWith('INSERT INTO koinonia_book_category_links')) {
        const bookId = String(params[0]);
        const catIds = (params[1] as string[]) ?? [];
        const set = bookCategoryLinks.get(bookId) ?? new Set<string>();
        for (const catId of catIds) set.add(catId);
        bookCategoryLinks.set(bookId, set);
        return { rows: [] };
      }

      if (n.includes('FROM koinonia_books b') && n.includes('WHERE b.id = $1 AND b.status = \'published\'')) {
        const book = books.get(String(params[0]));
        const userId = params[1] ? String(params[1]) : null;
        return { rows: book && book.status === 'published' ? [attachMeta(book, userId)] : [] };
      }

      if (n.includes('FROM koinonia_books b') && n.includes('WHERE b.id = $1')) {
        const book = books.get(String(params[0]));
        return { rows: book ? [attachMeta(book)] : [] };
      }

      if (n.includes('FROM koinonia_books b') && n.includes('is_purchased')) {
        const userId = params[0] ? String(params[0]) : null;
        return {
          rows: [...books.values()]
            .filter(b => b.status === 'published')
            .map(b => attachMeta(b, userId)),
        };
      }

      if (n.includes('FROM koinonia_books b')) {
        return {
          rows: [...books.values()].map(b => attachMeta(b)),
        };
      }

      if (n.startsWith('SELECT id FROM koinonia_books WHERE id = $1')) {
        const book = books.get(String(params[0]));
        return { rows: book ? [{ id: book.id }] : [] };
      }

      if (n.startsWith('SELECT user_id, display_name, email FROM koinonia_profiles')) {
        const target = String(params[0]).toLowerCase();
        const found = [...profiles.values()].find(
          p => p.email.toLowerCase() === target || p.user_id.toLowerCase() === target,
        );
        return { rows: found ? [found] : [] };
      }

      if (n.startsWith('INSERT INTO koinonia_book_purchases')) {
        const [book_id, user_id, granted_by, reference] = params as [string, string, string | null, string | null];
        const row = { book_id, user_id, status: 'paid' as const, granted_by, reference, paid_at: new Date() };
        purchases.set(`${book_id}:${user_id}`, row);
        return { rows: [row] };
      }

      if (n.startsWith('UPDATE koinonia_book_purchases SET status = \'revoked\'')) {
        const key = `${String(params[0])}:${String(params[1])}`;
        const existing = purchases.get(key);
        if (!existing) return { rows: [], rowCount: 0 };
        existing.status = 'revoked';
        return { rows: [], rowCount: 1 };
      }

      if (n.includes('FROM koinonia_book_purchases bp')) {
        const bookId = String(params[0]);
        const list = [...purchases.values()]
          .filter(p => p.book_id === bookId)
          .map(p => {
            const prof = profiles.get(p.user_id);
            return { ...p, display_name: prof?.display_name ?? null, email: prof?.email ?? null };
          });
        return { rows: list };
      }

      if (n.startsWith('DELETE FROM koinonia_books WHERE id = $1')) {
        const existed = books.delete(String(params[0]));
        return { rows: [], rowCount: existed ? 1 : 0 };
      }

      return { rows: [], rowCount: 0 };
    },
  };

  const dataDir = mkdtempSync(join(tmpdir(), 'koinonia-books-test-'));
  const app = createApp({
    config: {
      NODE_ENV: 'test',
      PORT: 0,
      API_URL: 'http://localhost',
      CORS_ORIGIN: 'https://admin.example.invalid',
      origins: ['https://admin.example.invalid'],
      DATABASE_URL: 'postgres://localhost/test',
      NEON_AUTH_BASE_URL: 'https://auth.example.invalid',
      NEON_JWKS_URL: 'https://auth.example.invalid/.well-known/jwks.json',
      DATA_DIR: dataDir,
      ADMIN_SESSION_MINUTES: 60,
    },
    pool: pool as never,
    verifyIdentity: token => Promise.resolve(token === 'token-user-1' ? 'user-1' : 'user-2'),
    r2,
    adminAuth: {
      handler: async () => new Response('{}'),
      api: { getSession: async () => ({ user: { id: 'admin-1' } }) },
    },
  });

  return {
    app,
    r2Objects,
    categories,
    cleanup: () => rmSync(dataDir, { recursive: true, force: true }),
  };
}

test('admin library creates categories automatically, stores PDF in R2, excludes from media library, and enforces paid unlock rules', async () => {
  const fixture = createLibraryFixture();
  try {
    const adminHeaders = { Origin: 'https://admin.example.invalid' };

    const freeForm = new FormData();
    freeForm.set('title', 'La puissance de la foi');
    freeForm.set('author', 'Pasteur Test');
    freeForm.set('description', 'Un guide pratique.');
    freeForm.set('accessType', 'free');
    freeForm.set('priceFcfa', '0');
    freeForm.set('status', 'published');
    freeForm.set('categories', JSON.stringify(['Foi', 'Délivrance']));
    freeForm.set('pdf', new File([new Uint8Array(minimalPdfBytes('Premiere page gratuite.'))], 'foi.pdf', { type: 'application/pdf' }));

    const freeRes = await fixture.app.request('/api/admin/library/books', {
      method: 'POST',
      headers: adminHeaders,
      body: freeForm,
    });
    assert.equal(freeRes.status, 201);
    const freeBook = await freeRes.json() as {
      id: string;
      categories: { name: string; slug: string }[];
      hasPdf: boolean;
      pageCount: number;
    };
    assert.equal(freeBook.hasPdf, true);
    assert.ok(freeBook.pageCount >= 1);
    assert.ok(freeBook.categories.some(c => c.slug === 'delivrance'));
    assert.ok(fixture.r2Objects.has(`library/books/${freeBook.id}/book.pdf`));
    assert.equal(libraryItem({ key: `library/books/${freeBook.id}/book.pdf`, size: 100 }), undefined);

    const paidForm = new FormData();
    paidForm.set('title', 'Ecole du ministere');
    paidForm.set('author', 'Pasteur Test');
    paidForm.set('description', 'Manuel complet.');
    paidForm.set('accessType', 'paid');
    paidForm.set('priceFcfa', '5000');
    paidForm.set('status', 'published');
    paidForm.set('categories', JSON.stringify(['Prière', 'Leadership']));
    paidForm.set('pdf', new File([new Uint8Array(minimalPdfBytes('Contenu payant exclusif.'))], 'manuel.pdf', { type: 'application/pdf' }));

    const paidRes = await fixture.app.request('/api/admin/library/books', {
      method: 'POST',
      headers: adminHeaders,
      body: paidForm,
    });
    assert.equal(paidRes.status, 201);
    const paidBook = await paidRes.json() as { id: string; accessType: string; priceFcfa: number };
    assert.equal(paidBook.accessType, 'paid');
    assert.equal(paidBook.priceFcfa, 5000);

    // Utilisateur 1 avant paiement : gratuit OK (lecture + download, pas d'audio), payant bloqué
    const listBefore = await fixture.app.request('/api/library/books', {
      headers: { Authorization: 'Bearer token-user-1' },
    });
    assert.equal(listBefore.status, 200);
    const mobileBooksBefore = await listBefore.json() as Array<{
      id: string;
      unlocked: boolean;
      canReadAudio: boolean;
      canDownload: boolean;
    }>;
    const freeEntry = mobileBooksBefore.find(b => b.id === freeBook.id)!;
    const paidEntryBefore = mobileBooksBefore.find(b => b.id === paidBook.id)!;
    assert.equal(freeEntry.unlocked, true);
    assert.equal(freeEntry.canDownload, true);
    assert.equal(freeEntry.canReadAudio, false);
    assert.equal(paidEntryBefore.unlocked, false);
    assert.equal(paidEntryBefore.canDownload, false);
    assert.equal(paidEntryBefore.canReadAudio, false);

    const unpaidDownload = await fixture.app.request(`/api/library/books/${paidBook.id}/download`, {
      headers: { Authorization: 'Bearer token-user-1' },
    });
    assert.equal(unpaidDownload.status, 403);

    const freeDownload = await fixture.app.request(`/api/library/books/${freeBook.id}/download`, {
      headers: { Authorization: 'Bearer token-user-1' },
    });
    assert.equal(freeDownload.status, 302);

    // Admin débloque le livre payant pour jean@example.com
    const grantRes = await fixture.app.request(`/api/admin/library/books/${paidBook.id}/purchases`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'jean@example.com', reference: 'MOMO-123' }),
    });
    assert.equal(grantRes.status, 201);

    // Après paiement : téléchargement ET lecture audio débloqués pour le livre payant
    const listAfter = await fixture.app.request('/api/library/books', {
      headers: { Authorization: 'Bearer token-user-1' },
    });
    const mobileBooksAfter = await listAfter.json() as Array<{
      id: string;
      unlocked: boolean;
      canReadAudio: boolean;
      canDownload: boolean;
    }>;
    const paidEntryAfter = mobileBooksAfter.find(b => b.id === paidBook.id)!;
    assert.equal(paidEntryAfter.unlocked, true);
    assert.equal(paidEntryAfter.canDownload, true);
    assert.equal(paidEntryAfter.canReadAudio, true);

    const paidDownload = await fixture.app.request(`/api/library/books/${paidBook.id}/download`, {
      headers: { Authorization: 'Bearer token-user-1' },
    });
    assert.equal(paidDownload.status, 302);

    const paidContent = await fixture.app.request(`/api/library/books/${paidBook.id}/content`, {
      headers: { Authorization: 'Bearer token-user-1' },
    });
    const contentJson = await paidContent.json() as { unlocked: boolean; canReadAudio: boolean; previewOnly: boolean; pages: string[] };
    assert.equal(contentJson.unlocked, true);
    assert.equal(contentJson.canReadAudio, true);
    assert.equal(contentJson.previewOnly, false);
    assert.ok(contentJson.pages.length >= 1);
  } finally {
    fixture.cleanup();
  }
});
