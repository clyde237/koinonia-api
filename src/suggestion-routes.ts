import { Hono, type Context as HonoContext } from 'hono';
import { z } from 'zod';
import { adminPermissions, type Admin } from './admin.js';
import type { Config } from './config.js';
import type { Database } from './db.js';
import { serveR2Image } from './media-library.js';
import type { R2Storage } from './r2.js';
import {
  SUGGESTION_KINDS,
  SUGGESTION_STATUSES,
  SUGGESTION_TARGETS,
  SuggestionDomainError,
  createPublicSuggestion,
  deleteAdminSuggestion,
  findSuggestionRow,
  listAdminSuggestions,
  toAdminSuggestionRecord,
  updateAdminSuggestionStatus,
} from './suggestions-repository.js';

type AdminContext = { Variables: { admin: Admin } };

const PUBLIC_WINDOW_MS = 10 * 60 * 1000;
const PUBLIC_MAX_SUBMISSIONS_PER_IP = 15;

const publicSuggestionSchema = z.object({
  target: z.enum(SUGGESTION_TARGETS, { error: 'Choisissez la cible concernée (App mobile, Admin ou Autre).' }),
  kind: z.enum(SUGGESTION_KINDS, { error: 'Précisez s’il s’agit d’un problème ou d’une amélioration.' }),
  description: z.string().trim()
    .min(5, 'Décrivez le problème ou la suggestion (au moins 5 caractères).')
    .max(4000, 'La description ne doit pas dépasser 4 000 caractères.'),
  proposedSolution: z.string().trim()
    .max(4000, 'La solution proposée ne doit pas dépasser 4 000 caractères.')
    .optional(),
});

const patchStatusSchema = z.object({
  status: z.enum(SUGGESTION_STATUSES),
}).strict();

function suggestionErrorResponse(c: HonoContext, error: unknown) {
  if (error instanceof SuggestionDomainError) {
    return c.json({ error: error.message }, error.status as 400 | 403 | 404 | 413 | 429 | 500 | 503);
  }
  throw error;
}

function createSubmissionLimiter(windowMs = PUBLIC_WINDOW_MS, maxRequests = PUBLIC_MAX_SUBMISSIONS_PER_IP) {
  const hits = new Map<string, number[]>();
  return function allow(clientKey: string, now = Date.now()): boolean {
    if (hits.size > 1000) {
      for (const [k, stamps] of hits.entries()) {
        if (!stamps.some(ts => now - ts < windowMs)) hits.delete(k);
      }
    }
    const recent = (hits.get(clientKey) ?? []).filter(ts => now - ts < windowMs);
    if (recent.length >= maxRequests) {
      hits.set(clientKey, recent);
      return false;
    }
    recent.push(now);
    hits.set(clientKey, recent);
    return true;
  };
}

function clientAddress(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  const realIp = req.headers.get('x-real-ip')?.trim();
  return forwarded || realIp || 'anonymous';
}

export function publicSuggestionRoutes({
  config,
  pool,
  r2 = null,
}: {
  config: Pick<Config, 'origins'>;
  pool: Database;
  r2?: R2Storage | null;
}) {
  const router = new Hono();
  const allowSubmission = createSubmissionLimiter();

  router.post('/', async c => {
    c.header('Cache-Control', 'no-store');
    const origin = c.req.header('Origin');
    if (origin && !config.origins.includes(origin)) {
      return c.json({ error: 'Origine non autorisée.' }, 403);
    }

    if (!allowSubmission(clientAddress(c.req.raw))) {
      return c.json({ error: 'Trop d’envois récents. Patientez quelques minutes avant de réessayer.' }, 429);
    }

    const contentType = c.req.header('Content-Type') ?? '';
    let rawFields: Record<string, unknown>;
    let imageFile: File | undefined;

    if (contentType.startsWith('multipart/form-data')) {
      const body = await c.req.parseBody().catch(() => null);
      if (!body) {
        return c.json({ error: 'Format de formulaire invalide.' }, 400);
      }
      const str = (field: string) => (typeof body[field] === 'string' ? (body[field] as string) : undefined);
      rawFields = {
        target: str('target'),
        kind: str('kind'),
        description: str('description'),
        proposedSolution: str('proposedSolution'),
      };
      if (body.image !== undefined && !(typeof body.image === 'string' && !body.image.trim())) {
        if (!(body.image instanceof File)) {
          return c.json({ error: 'Fichier image invalide.' }, 400);
        }
        if (body.image.size > 0 || body.image.name) {
          imageFile = body.image;
        }
      }
    } else if (contentType.startsWith('application/json')) {
      const body = await c.req.json().catch(() => null);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return c.json({ error: 'Corps JSON invalide.' }, 400);
      }
      rawFields = body as Record<string, unknown>;
    } else {
      return c.json({ error: 'Format de requête invalide.' }, 415);
    }

    const parsed = publicSuggestionSchema.safeParse(rawFields);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? 'Vérifiez les champs du formulaire.' }, 400);
    }

    try {
      const receipt = await createPublicSuggestion(pool, r2, {
        ...parsed.data,
        image: imageFile,
      });
      return c.json(receipt, 201);
    } catch (error) {
      return suggestionErrorResponse(c, error);
    }
  });

  return router;
}

export function adminSuggestionsRoutes({
  pool,
  r2 = null,
}: {
  pool: Database;
  r2?: R2Storage | null;
}) {
  const router = new Hono<AdminContext>();

  router.use('*', async (c, next) => {
    if (!adminPermissions(c.get('admin').role).includes('admins:manage')) {
      return c.json({ error: 'La rubrique Suggestions est réservée aux administrateurs.' }, 403);
    }
    await next();
  });

  router.get('/', async c => {
    return c.json(await listAdminSuggestions(pool));
  });

  router.get('/:id', async c => {
    try {
      const row = await findSuggestionRow(pool, c.req.param('id'));
      return c.json(toAdminSuggestionRecord(row));
    } catch (error) {
      return suggestionErrorResponse(c, error);
    }
  });

  router.on(['GET', 'HEAD'], '/:id/image', async c => {
    try {
      const row = await findSuggestionRow(pool, c.req.param('id'));
      return (await serveR2Image(c.req.raw, r2, row.image_key, { private: true }))
        ?? c.json({ error: 'Capture introuvable.' }, 404);
    } catch (error) {
      return suggestionErrorResponse(c, error);
    }
  });

  router.patch('/:id', async c => {
    const parsed = patchStatusSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Statut de suggestion invalide.' }, 400);
    }
    try {
      const updated = await updateAdminSuggestionStatus(pool, c.get('admin'), c.req.param('id'), parsed.data.status);
      return c.json(updated);
    } catch (error) {
      return suggestionErrorResponse(c, error);
    }
  });

  router.delete('/:id', async c => {
    try {
      await deleteAdminSuggestion(pool, r2, c.req.param('id'));
      return c.json({ deleted: c.req.param('id') });
    } catch (error) {
      return suggestionErrorResponse(c, error);
    }
  });

  return router;
}
