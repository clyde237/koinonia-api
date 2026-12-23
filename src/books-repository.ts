import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Admin } from './admin.js';
import type { Database } from './db.js';
import { classifyMedia, detectImageFormat, serveR2Image } from './media-library.js';
import type { R2Storage } from './r2.js';

export const BOOK_PDF_MAX_BYTES = 50 * 1024 * 1024;
export const BOOK_COVER_MAX_BYTES = 5 * 1024 * 1024;
export const BOOK_PREVIEW_PAGES = 2;

export const BOOK_ACCESS_TYPES = ['free', 'paid'] as const;
export const BOOK_STATUSES = ['draft', 'published', 'archived'] as const;

export type BookAccessType = typeof BOOK_ACCESS_TYPES[number];
export type BookStatus = typeof BOOK_STATUSES[number];

export type BookCategory = {
  id: string;
  name: string;
  slug: string;
};

export type AdminBookRecord = {
  id: string;
  title: string;
  author: string;
  description: string;
  accessType: BookAccessType;
  priceFcfa: number;
  status: BookStatus;
  hasPdf: boolean;
  hasCover: boolean;
  coverUrl?: string;
  pageCount: number;
  categories: BookCategory[];
  purchaseCount: number;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
};

export type MobileBookRecord = {
  id: string;
  title: string;
  author: string;
  description: string;
  accessType: BookAccessType;
  priceFcfa: number;
  unlocked: boolean;
  canReadAudio: boolean;
  canDownload: boolean;
  hasPdf: boolean;
  hasCover: boolean;
  coverUrl?: string;
  pageCount: number;
  categories: BookCategory[];
  createdAt: string;
  updatedAt: string;
};

export type MobileBookContent = {
  bookId: string;
  unlocked: boolean;
  canReadAudio: boolean;
  canDownload: boolean;
  pageCount: number;
  previewOnly: boolean;
  pages: string[];
};

export type BookPurchaseRecord = {
  bookId: string;
  userId: string;
  displayName?: string;
  email?: string;
  status: 'paid' | 'revoked';
  grantedBy?: string;
  reference?: string;
  paidAt: string;
};

export class BookDomainError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

type DbBookRow = {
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
  text_pages: unknown;
  created_by: string | null;
  created_at: string | Date;
  updated_at: string | Date;
  categories?: unknown;
  purchase_count?: number | string;
  is_purchased?: boolean;
};

function isoDate(value: string | Date | null | undefined): string {
  if (!value) return new Date().toISOString();
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function slugifyBookCategory(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

function parseCategoriesJson(raw: unknown): BookCategory[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(item => {
    if (!item || typeof item !== 'object') return [];
    const obj = item as Record<string, unknown>;
    if (typeof obj.id !== 'string' || typeof obj.name !== 'string' || typeof obj.slug !== 'string') return [];
    return [{ id: obj.id, name: obj.name, slug: obj.slug }];
  });
}

function parseTextPages(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string');
}

function mapAdminBook(row: DbBookRow): AdminBookRecord {
  const hasCover = Boolean(row.cover_key);
  return {
    id: row.id,
    title: row.title,
    author: row.author ?? '',
    description: row.description ?? '',
    accessType: row.access_type,
    priceFcfa: Number(row.price_fcfa ?? 0),
    status: row.status,
    hasPdf: Boolean(row.pdf_key),
    hasCover,
    ...(hasCover ? { coverUrl: `/api/admin/library/books/${row.id}/cover` } : {}),
    pageCount: Number(row.page_count ?? 0),
    categories: parseCategoriesJson(row.categories),
    purchaseCount: Number(row.purchase_count ?? 0),
    ...(row.created_by ? { createdBy: row.created_by } : {}),
    createdAt: isoDate(row.created_at),
    updatedAt: isoDate(row.updated_at),
  };
}

export function mapMobileBook(row: DbBookRow): MobileBookRecord {
  const hasPdf = Boolean(row.pdf_key);
  const hasCover = Boolean(row.cover_key);
  const pageCount = Number(row.page_count ?? 0);
  const unlocked = row.access_type === 'free' || Boolean(row.is_purchased);
  // La lecture audio est exclusivement réservée aux livres payants dont l'accès est débloqué.
  const canReadAudio = row.access_type === 'paid' && unlocked && pageCount > 0;
  const canDownload = hasPdf && unlocked;

  return {
    id: row.id,
    title: row.title,
    author: row.author ?? '',
    description: row.description ?? '',
    accessType: row.access_type,
    priceFcfa: Number(row.price_fcfa ?? 0),
    unlocked,
    canReadAudio,
    canDownload,
    hasPdf,
    hasCover,
    ...(hasCover ? { coverUrl: `/api/library/books/${row.id}/cover` } : {}),
    pageCount,
    categories: parseCategoriesJson(row.categories),
    createdAt: isoDate(row.created_at),
    updatedAt: isoDate(row.updated_at),
  };
}

function localAssetPath(dataDir: string, key: string): string {
  return join(dataDir, key);
}

async function storeBookAsset(
  r2: R2Storage | null,
  dataDir: string,
  key: string,
  bytes: Uint8Array,
  contentType: string,
): Promise<void> {
  if (r2) {
    await r2.uploadBuffer(key, bytes, contentType);
    return;
  }
  const dest = localAssetPath(dataDir, key);
  await mkdir(join(dest, '..'), { recursive: true });
  await writeFile(dest, bytes, { mode: 0o600 });
}

async function removeBookAssets(r2: R2Storage | null, dataDir: string, keys: (string | null | undefined)[]): Promise<void> {
  const valid = keys.filter((key): key is string => Boolean(key));
  if (!valid.length) return;
  if (r2) {
    await r2.deleteKeys(valid).catch(() => {});
    return;
  }
  await Promise.all(valid.map(key => rm(localAssetPath(dataDir, key), { force: true }).catch(() => {})));
}

export async function extractPdfTextPages(bytes: Uint8Array): Promise<{ pageCount: number; pages: string[] }> {
  if (bytes.byteLength < 5 || Buffer.from(bytes.subarray(0, 5)).toString('ascii') !== '%PDF-') {
    throw new BookDomainError('Le fichier fourni n’est pas un document PDF valide.', 400);
  }
  try {
    const { getDocumentProxy, extractText } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    const result = await extractText(pdf, { mergePages: false });
    const rawPages = Array.isArray(result.text) ? result.text : [String(result.text ?? '')];
    const pages = rawPages.map(page =>
      page
        .replace(/\r\n/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim(),
    );
    return {
      pageCount: Math.max(Number(result.totalPages ?? pages.length) || 0, pages.length),
      pages,
    };
  } catch {
    return { pageCount: 0, pages: [] };
  }
}

export async function listBookCategories(pool: Database): Promise<BookCategory[]> {
  const res = await pool.query(
    'SELECT id, name, slug FROM koinonia_book_categories ORDER BY name ASC',
    [],
    { retryRead: true },
  );
  return res.rows as BookCategory[];
}

export async function ensureBookCategories(pool: Database, rawNames: string[]): Promise<BookCategory[]> {
  const normalized: Array<{ name: string; slug: string }> = [];
  const seen = new Set<string>();

  for (const raw of rawNames) {
    const name = raw.replace(/\s+/g, ' ').trim().slice(0, 50);
    if (!name) continue;
    const slug = slugifyBookCategory(name);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    normalized.push({ name, slug });
    if (normalized.length >= 12) break;
  }

  const resolved: BookCategory[] = [];
  for (const entry of normalized) {
    const existing = await pool.query(
      'SELECT id, name, slug FROM koinonia_book_categories WHERE slug = $1',
      [entry.slug],
    );
    if (existing.rows[0]) {
      resolved.push(existing.rows[0] as BookCategory);
      continue;
    }
    const id = `cat-${randomUUID().slice(0, 8)}`;
    const inserted = await pool.query(
      `INSERT INTO koinonia_book_categories (id, name, slug)
       VALUES ($1, $2, $3)
       ON CONFLICT (slug) DO UPDATE SET slug = EXCLUDED.slug
       RETURNING id, name, slug`,
      [id, entry.name, entry.slug],
    );
    resolved.push(inserted.rows[0] as BookCategory);
  }
  return resolved;
}

async function syncBookCategoryLinks(pool: Database, bookId: string, categories: BookCategory[]): Promise<void> {
  await pool.query('DELETE FROM koinonia_book_category_links WHERE book_id = $1', [bookId]);
  if (!categories.length) return;
  await pool.query(
    `INSERT INTO koinonia_book_category_links (book_id, category_id)
     SELECT $1, unnest($2::text[])
     ON CONFLICT DO NOTHING`,
    [bookId, categories.map(cat => cat.id)],
  );
}

const BOOK_CATEGORIES_LATERAL = `
  LEFT JOIN LATERAL (
    SELECT COALESCE(
      json_agg(json_build_object('id', c.id, 'name', c.name, 'slug', c.slug) ORDER BY c.name),
      '[]'::json
    ) AS categories
    FROM koinonia_book_category_links l
    JOIN koinonia_book_categories c ON c.id = l.category_id
    WHERE l.book_id = b.id
  ) cats ON true
`;

export async function listAdminBooks(pool: Database, status?: BookStatus): Promise<AdminBookRecord[]> {
  const params: unknown[] = [];
  const where = status ? (params.push(status), 'WHERE b.status = $1') : '';
  const res = await pool.query(
    `SELECT b.*,
            cats.categories,
            COALESCE(p.purchase_count, 0) AS purchase_count
     FROM koinonia_books b
     ${BOOK_CATEGORIES_LATERAL}
     LEFT JOIN LATERAL (
       SELECT count(*)::int AS purchase_count
       FROM koinonia_book_purchases bp
       WHERE bp.book_id = b.id AND bp.status = 'paid'
     ) p ON true
     ${where}
     ORDER BY b.updated_at DESC, b.created_at DESC`,
    params,
    { retryRead: true },
  );
  return (res.rows as DbBookRow[]).map(mapAdminBook);
}

export async function findBookById(pool: Database, id: string): Promise<DbBookRow | undefined> {
  const res = await pool.query(
    `SELECT b.*,
            cats.categories,
            COALESCE(p.purchase_count, 0) AS purchase_count
     FROM koinonia_books b
     ${BOOK_CATEGORIES_LATERAL}
     LEFT JOIN LATERAL (
       SELECT count(*)::int AS purchase_count
       FROM koinonia_book_purchases bp
       WHERE bp.book_id = b.id AND bp.status = 'paid'
     ) p ON true
     WHERE b.id = $1`,
    [id],
    { retryRead: true },
  );
  return res.rows[0] as DbBookRow | undefined;
}

export async function listMobileBooks(
  pool: Database,
  options: { userId?: string; categorySlug?: string; accessType?: BookAccessType } = {},
): Promise<MobileBookRecord[]> {
  const params: unknown[] = [options.userId ?? null];
  const conditions: string[] = ["b.status = 'published'"];

  if (options.accessType) {
    params.push(options.accessType);
    conditions.push(`b.access_type = $${params.length}`);
  }
  if (options.categorySlug) {
    params.push(options.categorySlug);
    conditions.push(`EXISTS (
      SELECT 1 FROM koinonia_book_category_links fl
      JOIN koinonia_book_categories fc ON fc.id = fl.category_id
      WHERE fl.book_id = b.id AND fc.slug = $${params.length}
    )`);
  }

  const res = await pool.query(
    `SELECT b.*,
            cats.categories,
            EXISTS (
              SELECT 1 FROM koinonia_book_purchases bp
              WHERE bp.book_id = b.id AND bp.user_id = $1 AND bp.status = 'paid'
            ) AS is_purchased
     FROM koinonia_books b
     ${BOOK_CATEGORIES_LATERAL}
     WHERE ${conditions.join(' AND ')}
     ORDER BY b.updated_at DESC, b.created_at DESC`,
    params,
    { retryRead: true },
  );
  return (res.rows as DbBookRow[]).map(mapMobileBook);
}

export async function getMobileBookForUser(
  pool: Database,
  bookId: string,
  userId?: string,
): Promise<{ row: DbBookRow; book: MobileBookRecord } | undefined> {
  const res = await pool.query(
    `SELECT b.*,
            cats.categories,
            EXISTS (
              SELECT 1 FROM koinonia_book_purchases bp
              WHERE bp.book_id = b.id AND bp.user_id = $2 AND bp.status = 'paid'
            ) AS is_purchased
     FROM koinonia_books b
     ${BOOK_CATEGORIES_LATERAL}
     WHERE b.id = $1 AND b.status = 'published'`,
    [bookId, userId ?? null],
    { retryRead: true },
  );
  const row = res.rows[0] as DbBookRow | undefined;
  if (!row) return undefined;
  return { row, book: mapMobileBook(row) };
}

export function buildMobileBookContent(row: DbBookRow): MobileBookContent {
  const book = mapMobileBook(row);
  const allPages = parseTextPages(row.text_pages);
  if (book.unlocked) {
    return {
      bookId: book.id,
      unlocked: true,
      canReadAudio: book.canReadAudio,
      canDownload: book.canDownload,
      pageCount: book.pageCount,
      previewOnly: false,
      pages: allPages,
    };
  }
  return {
    bookId: book.id,
    unlocked: false,
    canReadAudio: false,
    canDownload: false,
    pageCount: book.pageCount,
    previewOnly: true,
    pages: allPages.slice(0, BOOK_PREVIEW_PAGES),
  };
}

export type SaveBookInput = {
  title: string;
  author: string;
  description: string;
  accessType: BookAccessType;
  priceFcfa: number;
  status: BookStatus;
  categories: string[];
  pdfBytes?: Uint8Array;
  coverBytes?: Uint8Array;
  removeCover?: boolean;
};

export async function createAdminBook(
  pool: Database,
  r2: R2Storage | null,
  dataDir: string,
  admin: Admin,
  input: SaveBookInput,
): Promise<AdminBookRecord> {
  if (!input.pdfBytes) {
    throw new BookDomainError('Joignez le fichier PDF du livre.', 400);
  }
  if (input.pdfBytes.byteLength > BOOK_PDF_MAX_BYTES) {
    throw new BookDomainError('Le fichier PDF ne doit pas dépasser 50 Mo.', 400);
  }
  if (input.accessType === 'paid' && input.priceFcfa <= 0) {
    throw new BookDomainError('Indiquez un tarif en FCFA supérieur à 0 pour un livre payant.', 400);
  }

  const id = randomUUID();
  const extracted = await extractPdfTextPages(input.pdfBytes);
  const pdfKey = `library/books/${id}/book.pdf`;
  const uploadedKeys: string[] = [pdfKey];
  let coverKey: string | null = null;

  try {
    await storeBookAsset(r2, dataDir, pdfKey, input.pdfBytes, 'application/pdf');
    if (input.coverBytes) {
      if (input.coverBytes.byteLength > BOOK_COVER_MAX_BYTES) {
        throw new BookDomainError('L’image de couverture ne doit pas dépasser 5 Mo.', 400);
      }
      const coverFormat = detectImageFormat(input.coverBytes);
      if (!coverFormat) {
        throw new BookDomainError('Utilisez une image de couverture JPEG, PNG ou WebP.', 400);
      }
      coverKey = `library/books/${id}/cover.${coverFormat.ext}`;
      uploadedKeys.push(coverKey);
      await storeBookAsset(r2, dataDir, coverKey, input.coverBytes, coverFormat.mime);
    }

    const categories = await ensureBookCategories(pool, input.categories);
    const priceFcfa = input.accessType === 'free' ? 0 : Math.round(input.priceFcfa);

    await pool.query(
      `INSERT INTO koinonia_books (
        id, title, author, description, access_type, price_fcfa, status,
        pdf_key, cover_key, page_count, text_pages, created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)`,
      [
        id,
        input.title.trim(),
        input.author.trim(),
        input.description.trim(),
        input.accessType,
        priceFcfa,
        input.status,
        pdfKey,
        coverKey,
        extracted.pageCount,
        JSON.stringify(extracted.pages),
        admin.email,
      ],
    );
    await syncBookCategoryLinks(pool, id, categories);
    const created = await findBookById(pool, id);
    if (!created) throw new BookDomainError('Livre introuvable après création.', 500);
    return mapAdminBook(created);
  } catch (error) {
    await removeBookAssets(r2, dataDir, uploadedKeys);
    throw error;
  }
}

export async function updateAdminBook(
  pool: Database,
  r2: R2Storage | null,
  dataDir: string,
  id: string,
  input: SaveBookInput,
): Promise<AdminBookRecord> {
  const existing = await findBookById(pool, id);
  if (!existing) {
    throw new BookDomainError('Livre introuvable.', 404);
  }
  if (input.accessType === 'paid' && input.priceFcfa <= 0) {
    throw new BookDomainError('Indiquez un tarif en FCFA supérieur à 0 pour un livre payant.', 400);
  }

  let pdfKey = existing.pdf_key;
  let coverKey = existing.cover_key;
  let pageCount = existing.page_count;
  let textPages = parseTextPages(existing.text_pages);
  const cleanupKeys: string[] = [];
  const newlyUploaded: string[] = [];

  try {
    if (input.pdfBytes) {
      if (input.pdfBytes.byteLength > BOOK_PDF_MAX_BYTES) {
        throw new BookDomainError('Le fichier PDF ne doit pas dépasser 50 Mo.', 400);
      }
      const extracted = await extractPdfTextPages(input.pdfBytes);
      const nextPdfKey = `library/books/${id}/book-${randomUUID().slice(0, 8)}.pdf`;
      await storeBookAsset(r2, dataDir, nextPdfKey, input.pdfBytes, 'application/pdf');
      newlyUploaded.push(nextPdfKey);
      if (pdfKey && pdfKey !== nextPdfKey) cleanupKeys.push(pdfKey);
      pdfKey = nextPdfKey;
      pageCount = extracted.pageCount;
      textPages = extracted.pages;
    }

    if (input.coverBytes) {
      if (input.coverBytes.byteLength > BOOK_COVER_MAX_BYTES) {
        throw new BookDomainError('L’image de couverture ne doit pas dépasser 5 Mo.', 400);
      }
      const coverFormat = detectImageFormat(input.coverBytes);
      if (!coverFormat) {
        throw new BookDomainError('Utilisez une image de couverture JPEG, PNG ou WebP.', 400);
      }
      const nextCoverKey = `library/books/${id}/cover-${randomUUID().slice(0, 8)}.${coverFormat.ext}`;
      await storeBookAsset(r2, dataDir, nextCoverKey, input.coverBytes, coverFormat.mime);
      newlyUploaded.push(nextCoverKey);
      if (coverKey && coverKey !== nextCoverKey) cleanupKeys.push(coverKey);
      coverKey = nextCoverKey;
    } else if (input.removeCover && coverKey) {
      cleanupKeys.push(coverKey);
      coverKey = null;
    }

    const categories = await ensureBookCategories(pool, input.categories);
    const priceFcfa = input.accessType === 'free' ? 0 : Math.round(input.priceFcfa);

    await pool.query(
      `UPDATE koinonia_books
       SET title = $2,
           author = $3,
           description = $4,
           access_type = $5,
           price_fcfa = $6,
           status = $7,
           pdf_key = $8,
           cover_key = $9,
           page_count = $10,
           text_pages = $11::jsonb,
           updated_at = now()
       WHERE id = $1`,
      [
        id,
        input.title.trim(),
        input.author.trim(),
        input.description.trim(),
        input.accessType,
        priceFcfa,
        input.status,
        pdfKey,
        coverKey,
        pageCount,
        JSON.stringify(textPages),
      ],
    );
    await syncBookCategoryLinks(pool, id, categories);
    await removeBookAssets(r2, dataDir, cleanupKeys);

    const updated = await findBookById(pool, id);
    if (!updated) throw new BookDomainError('Livre introuvable après mise à jour.', 404);
    return mapAdminBook(updated);
  } catch (error) {
    await removeBookAssets(r2, dataDir, newlyUploaded);
    throw error;
  }
}

export async function deleteAdminBook(
  pool: Database,
  r2: R2Storage | null,
  dataDir: string,
  id: string,
): Promise<void> {
  const existing = await findBookById(pool, id);
  if (!existing) {
    throw new BookDomainError('Livre introuvable.', 404);
  }
  await pool.query('DELETE FROM koinonia_books WHERE id = $1', [id]);
  await removeBookAssets(r2, dataDir, [existing.pdf_key, existing.cover_key]);
}

export async function listBookPurchases(pool: Database, bookId: string): Promise<BookPurchaseRecord[]> {
  const existing = await pool.query('SELECT id FROM koinonia_books WHERE id = $1', [bookId]);
  if (!existing.rows[0]) {
    throw new BookDomainError('Livre introuvable.', 404);
  }
  const res = await pool.query(
    `SELECT bp.book_id, bp.user_id, bp.status, bp.granted_by, bp.reference, bp.paid_at,
            p.display_name, p.email
     FROM koinonia_book_purchases bp
     LEFT JOIN koinonia_profiles p ON p.user_id = bp.user_id
     WHERE bp.book_id = $1
     ORDER BY bp.paid_at DESC`,
    [bookId],
    { retryRead: true },
  );
  return res.rows.map(row => ({
    bookId: String(row.book_id),
    userId: String(row.user_id),
    ...(row.display_name ? { displayName: String(row.display_name) } : {}),
    ...(row.email ? { email: String(row.email) } : {}),
    status: row.status === 'revoked' ? 'revoked' : 'paid',
    ...(row.granted_by ? { grantedBy: String(row.granted_by) } : {}),
    ...(row.reference ? { reference: String(row.reference) } : {}),
    paidAt: isoDate(row.paid_at),
  }));
}

export async function grantBookPurchase(
  pool: Database,
  bookId: string,
  identifier: string,
  admin: Admin,
  reference?: string,
): Promise<BookPurchaseRecord> {
  const book = await findBookById(pool, bookId);
  if (!book) {
    throw new BookDomainError('Livre introuvable.', 404);
  }
  const cleaned = identifier.trim();
  if (!cleaned) {
    throw new BookDomainError('Indiquez l’e-mail ou l’identifiant du membre.', 400);
  }

  const profileRes = await pool.query(
    `SELECT user_id, display_name, email
     FROM koinonia_profiles
     WHERE LOWER(COALESCE(email, '')) = LOWER($1) OR user_id = $1
     LIMIT 1`,
    [cleaned],
  );
  const profile = profileRes.rows[0] as { user_id: string; display_name?: string; email?: string } | undefined;
  const userId = profile?.user_id ?? (!cleaned.includes('@') ? cleaned : undefined);
  if (!userId) {
    throw new BookDomainError('Aucun membre trouvé avec cette adresse e-mail.', 404);
  }

  const ref = reference?.trim() || null;
  const res = await pool.query(
    `INSERT INTO koinonia_book_purchases (book_id, user_id, status, granted_by, reference, paid_at)
     VALUES ($1, $2, 'paid', $3, $4, now())
     ON CONFLICT (book_id, user_id) DO UPDATE
     SET status = 'paid', granted_by = EXCLUDED.granted_by, reference = COALESCE(EXCLUDED.reference, koinonia_book_purchases.reference), paid_at = now()
     RETURNING book_id, user_id, status, granted_by, reference, paid_at`,
    [bookId, userId, admin.email, ref],
  );
  const row = res.rows[0];
  return {
    bookId: String(row.book_id),
    userId: String(row.user_id),
    ...(profile?.display_name ? { displayName: String(profile.display_name) } : {}),
    ...(profile?.email ? { email: String(profile.email) } : {}),
    status: 'paid',
    ...(row.granted_by ? { grantedBy: String(row.granted_by) } : {}),
    ...(row.reference ? { reference: String(row.reference) } : {}),
    paidAt: isoDate(row.paid_at),
  };
}

export async function revokeBookPurchase(pool: Database, bookId: string, userId: string): Promise<void> {
  const res = await pool.query(
    `UPDATE koinonia_book_purchases
     SET status = 'revoked'
     WHERE book_id = $1 AND user_id = $2`,
    [bookId, userId],
  );
  if (!res.rowCount) {
    throw new BookDomainError('Accès introuvable pour ce membre.', 404);
  }
}

export async function serveBookCover(
  request: Request,
  r2: R2Storage | null,
  dataDir: string,
  coverKey: string | null,
): Promise<Response | undefined> {
  if (!coverKey) return undefined;
  if (r2) {
    return serveR2Image(request, r2, coverKey);
  }
  const format = classifyMedia(coverKey);
  if (!format || format.kind !== 'image') return undefined;
  const fullPath = localAssetPath(dataDir, coverKey);
  const info = await stat(fullPath).catch(() => null);
  if (!info?.size) return undefined;
  const headers = new Headers({
    'Content-Type': format.mime,
    'Content-Length': String(info.size),
    'Cache-Control': 'public, max-age=86400',
  });
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
  const bytes = await readFile(fullPath).catch(() => null);
  if (!bytes) return undefined;
  return new Response(new Uint8Array(bytes), { status: 200, headers });
}

export async function serveBookPdf(
  request: Request,
  r2: R2Storage | null,
  dataDir: string,
  pdfKey: string | null,
  title: string,
  attachment: boolean,
): Promise<Response | undefined> {
  if (!pdfKey) return undefined;
  const safeFilename = `${slugifyBookCategory(title) || 'livre-koinonia'}.pdf`;

  if (r2) {
    const meta = await r2.headObject(pdfKey);
    if (!meta) return undefined;
    const headers = new Headers({
      'Content-Type': 'application/pdf',
      'Content-Length': String(meta.size),
      'Content-Disposition': `${attachment ? 'attachment' : 'inline'}; filename="${safeFilename}"`,
      'Cache-Control': 'no-store',
    });
    if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
    const signed = await r2.getSignedMediaUrl(pdfKey, {
      filename: safeFilename,
      attachment,
      contentType: 'application/pdf',
      private: true,
      expiresIn: 300,
    });
    return new Response(null, {
      status: 302,
      headers: { Location: signed, 'Cache-Control': 'no-store' },
    });
  }

  const fullPath = localAssetPath(dataDir, pdfKey);
  const info = await stat(fullPath).catch(() => null);
  if (!info?.size) return undefined;
  const headers = new Headers({
    'Content-Type': 'application/pdf',
    'Content-Length': String(info.size),
    'Content-Disposition': `${attachment ? 'attachment' : 'inline'}; filename="${safeFilename}"`,
    'Cache-Control': 'no-store',
  });
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
  const bytes = await readFile(fullPath).catch(() => null);
  if (!bytes) return undefined;
  return new Response(new Uint8Array(bytes), { status: 200, headers });
}
