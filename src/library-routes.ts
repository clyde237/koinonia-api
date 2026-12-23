import { Hono, type Context as HonoContext } from 'hono';
import { z } from 'zod';
import type { Admin } from './admin.js';
import {
  BOOK_ACCESS_TYPES,
  BOOK_STATUSES,
  BookDomainError,
  buildMobileBookContent,
  createAdminBook,
  deleteAdminBook,
  findBookById,
  getMobileBookForUser,
  grantBookPurchase,
  listAdminBooks,
  listBookCategories,
  listBookPurchases,
  listMobileBooks,
  revokeBookPurchase,
  serveBookCover,
  serveBookPdf,
  updateAdminBook,
} from './books-repository.js';
import type { Database } from './db.js';
import type { createIdentityVerifier } from './identity.js';
import type { R2Storage } from './r2.js';
import { ServiceUnavailableError } from './service-errors.js';

type AdminContext = { Variables: { admin: Admin } };

const saveBookFieldsSchema = z.object({
  title: z.string().trim().min(1, 'Renseignez le titre du livre.').max(180),
  author: z.string().trim().max(140).default(''),
  description: z.string().trim().max(4000).default(''),
  accessType: z.enum(BOOK_ACCESS_TYPES).default('free'),
  priceFcfa: z.coerce.number().int().min(0).max(10_000_000).default(0),
  status: z.enum(BOOK_STATUSES).default('published'),
  categories: z.array(z.string()).default([]),
  removeCover: z.boolean().optional(),
});

const grantPurchaseSchema = z.object({
  identifier: z.string().trim().min(1, 'Indiquez l’e-mail ou l’identifiant du membre.').max(180),
  reference: z.string().trim().max(120).optional(),
});

function domainErrorResponse<T extends { Variables: Record<string, unknown> }>(c: HonoContext<T>, error: unknown) {
  if (error instanceof BookDomainError) {
    return c.json({ error: error.message }, error.status as 400 | 403 | 404 | 409 | 500);
  }
  throw error;
}

function parseCategoriesField(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string');
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
      } catch {
        return [];
      }
    }
    return trimmed.split(',').map(item => item.trim()).filter(Boolean);
  }
  return [];
}

async function readBookPayload(c: HonoContext<AdminContext>) {
  const contentType = c.req.header('Content-Type') ?? '';
  if (contentType.startsWith('multipart/form-data')) {
    const body = await c.req.parseBody();
    const raw = {
      title: typeof body.title === 'string' ? body.title : '',
      author: typeof body.author === 'string' ? body.author : '',
      description: typeof body.description === 'string' ? body.description : '',
      accessType: typeof body.accessType === 'string' ? body.accessType : 'free',
      priceFcfa: typeof body.priceFcfa === 'string' ? body.priceFcfa : '0',
      status: typeof body.status === 'string' ? body.status : 'published',
      categories: parseCategoriesField(body.categories),
      removeCover: body.removeCover === 'true',
    };
    const parsed = saveBookFieldsSchema.safeParse(raw);
    if (!parsed.success) {
      return { error: parsed.error.issues[0]?.message ?? 'Vérifiez les informations du livre.' };
    }
    const pdfFile = body.pdf instanceof File && body.pdf.size > 0 ? body.pdf : undefined;
    const coverFile = body.cover instanceof File && body.cover.size > 0 ? body.cover : undefined;
    return {
      data: {
        ...parsed.data,
        ...(pdfFile ? { pdfBytes: new Uint8Array(await pdfFile.arrayBuffer()) } : {}),
        ...(coverFile ? { coverBytes: new Uint8Array(await coverFile.arrayBuffer()) } : {}),
      },
    };
  }

  const json = await c.req.json().catch(() => null);
  const parsed = saveBookFieldsSchema.safeParse(json);
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Vérifiez les informations du livre.' };
  }
  return { data: parsed.data };
}

export function adminLibraryRoutes({
  pool,
  r2 = null,
  dataDir,
}: {
  pool: Database;
  r2?: R2Storage | null;
  dataDir: string;
}) {
  const router = new Hono<AdminContext>();

  router.get('/categories', async c => {
    return c.json(await listBookCategories(pool));
  });

  router.get('/books', async c => {
    const statusParam = c.req.query('status');
    const status = BOOK_STATUSES.includes(statusParam as typeof BOOK_STATUSES[number])
      ? (statusParam as typeof BOOK_STATUSES[number])
      : undefined;
    return c.json(await listAdminBooks(pool, status));
  });

  router.post('/books', async c => {
    const parsed = await readBookPayload(c);
    if (parsed.error || !parsed.data) {
      return c.json({ error: parsed.error ?? 'Données du livre invalides.' }, 400);
    }
    try {
      const created = await createAdminBook(pool, r2, dataDir, c.get('admin'), parsed.data);
      return c.json(created, 201);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  router.put('/books/:id', async c => {
    const parsed = await readBookPayload(c);
    if (parsed.error || !parsed.data) {
      return c.json({ error: parsed.error ?? 'Données du livre invalides.' }, 400);
    }
    try {
      const updated = await updateAdminBook(pool, r2, dataDir, c.req.param('id'), parsed.data);
      return c.json(updated);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  router.delete('/books/:id', async c => {
    try {
      const id = c.req.param('id');
      await deleteAdminBook(pool, r2, dataDir, id);
      return c.json({ deleted: id });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  router.on(['GET', 'HEAD'], '/books/:id/cover', async c => {
    const row = await findBookById(pool, c.req.param('id'));
    if (!row) return c.json({ error: 'Livre introuvable.' }, 404);
    return (await serveBookCover(c.req.raw, r2, dataDir, row.cover_key))
      ?? c.json({ error: 'Couverture introuvable.' }, 404);
  });

  router.on(['GET', 'HEAD'], '/books/:id/pdf', async c => {
    const row = await findBookById(pool, c.req.param('id'));
    if (!row) return c.json({ error: 'Livre introuvable.' }, 404);
    return (await serveBookPdf(c.req.raw, r2, dataDir, row.pdf_key, row.title, false))
      ?? c.json({ error: 'Document PDF introuvable.' }, 404);
  });

  router.get('/books/:id/purchases', async c => {
    try {
      return c.json(await listBookPurchases(pool, c.req.param('id')));
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  router.post('/books/:id/purchases', async c => {
    const parsed = grantPurchaseSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? 'Vérifiez les informations.' }, 400);
    }
    try {
      const granted = await grantBookPurchase(
        pool,
        c.req.param('id'),
        parsed.data.identifier,
        c.get('admin'),
        parsed.data.reference,
      );
      return c.json(granted, 201);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  router.delete('/books/:id/purchases/:userId', async c => {
    try {
      await revokeBookPurchase(pool, c.req.param('id'), c.req.param('userId'));
      return c.json({ revoked: c.req.param('userId') });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  return router;
}

export function mobileLibraryRoutes({
  pool,
  verifyIdentity,
  r2 = null,
  dataDir,
}: {
  pool: Database;
  verifyIdentity: ReturnType<typeof createIdentityVerifier>;
  r2?: R2Storage | null;
  dataDir: string;
}) {
  const router = new Hono();

  router.use('*', async (c, next) => {
    if (!c.req.path.endsWith('/cover')) c.header('Cache-Control', 'no-store');
    await next();
  });

  async function resolveOptionalUserId(header: string | undefined): Promise<{ userId?: string; expired?: boolean }> {
    const token = header?.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token) return {};
    try {
      return { userId: await verifyIdentity(token) };
    } catch (error) {
      if (error instanceof ServiceUnavailableError) throw error;
      return { expired: true };
    }
  }

  router.get('/categories', async c => {
    return c.json(await listBookCategories(pool));
  });

  router.get('/books', async c => {
    const auth = await resolveOptionalUserId(c.req.header('Authorization'));
    if (auth.expired) return c.json({ error: 'Votre session a expiré. Reconnectez-vous.' }, 401);
    const categorySlug = c.req.query('category')?.trim() || undefined;
    const accessParam = c.req.query('accessType');
    const accessType = BOOK_ACCESS_TYPES.includes(accessParam as typeof BOOK_ACCESS_TYPES[number])
      ? (accessParam as typeof BOOK_ACCESS_TYPES[number])
      : undefined;
    return c.json(await listMobileBooks(pool, { userId: auth.userId, categorySlug, accessType }));
  });

  router.get('/books/:id', async c => {
    const auth = await resolveOptionalUserId(c.req.header('Authorization'));
    if (auth.expired) return c.json({ error: 'Votre session a expiré. Reconnectez-vous.' }, 401);
    const found = await getMobileBookForUser(pool, c.req.param('id'), auth.userId);
    if (!found) return c.json({ error: 'Livre introuvable.' }, 404);
    return c.json(found.book);
  });

  router.get('/books/:id/content', async c => {
    const auth = await resolveOptionalUserId(c.req.header('Authorization'));
    if (auth.expired) return c.json({ error: 'Votre session a expiré. Reconnectez-vous.' }, 401);
    const found = await getMobileBookForUser(pool, c.req.param('id'), auth.userId);
    if (!found) return c.json({ error: 'Livre introuvable.' }, 404);
    return c.json(buildMobileBookContent(found.row));
  });

  router.on(['GET', 'HEAD'], '/books/:id/cover', async c => {
    const row = await findBookById(pool, c.req.param('id'));
    if (!row || row.status !== 'published') return c.json({ error: 'Couverture introuvable.' }, 404);
    return (await serveBookCover(c.req.raw, r2, dataDir, row.cover_key))
      ?? c.json({ error: 'Couverture introuvable.' }, 404);
  });

  router.on(['GET', 'HEAD'], '/books/:id/download', async c => {
    const auth = await resolveOptionalUserId(c.req.header('Authorization'));
    if (auth.expired) return c.json({ error: 'Votre session a expiré. Reconnectez-vous.' }, 401);
    const found = await getMobileBookForUser(pool, c.req.param('id'), auth.userId);
    if (!found) return c.json({ error: 'Livre introuvable.' }, 404);
    if (!found.book.unlocked) {
      return c.json({
        error: 'Le téléchargement est réservé aux livres gratuits ou déjà achetés.',
        code: 'BOOK_PAYMENT_REQUIRED',
      }, 403);
    }
    return (await serveBookPdf(c.req.raw, r2, dataDir, found.row.pdf_key, found.row.title, true))
      ?? c.json({ error: 'Fichier PDF indisponible pour ce livre.' }, 404);
  });

  return router;
}
