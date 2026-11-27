import { Hono, type Context as HonoContext } from 'hono';
import { z } from 'zod';
import type { Config } from './config.js';
import type { Database } from './db.js';
import type { createIdentityVerifier } from './identity.js';
import type { R2Storage } from './r2.js';
import { ServiceUnavailableError } from './service-errors.js';
import {
  CommunityDomainError,
  findCommunityById,
  leaveCommunityOrCancelRequest,
  listMobileCommunities,
  listMobileMessagesForMember,
  postMobileMessageFromMember,
  requestJoinCommunity,
  serveCommunityPhoto,
  setMobileCommunityNotifications,
} from './communities-repository.js';

type Context = { Variables: { userId?: string } };

const messageSchema = z.object({
  body: z.string().trim().min(1, 'Écrivez un message.').max(2000),
});

const notificationsSchema = z.object({
  enabled: z.boolean(),
});

function domainErrorResponse(c: HonoContext<Context>, error: unknown) {
  if (error instanceof CommunityDomainError) {
    return c.json({ error: error.message }, error.status as 400 | 403 | 404 | 409);
  }
  throw error;
}

export function mobileCommunityRoutes({
  config,
  pool,
  verifyIdentity,
  r2 = null,
}: {
  config: Config;
  pool: Database;
  verifyIdentity: ReturnType<typeof createIdentityVerifier>;
  r2?: R2Storage | null;
}) {
  const router = new Hono<Context>();

  router.use('*', async (c, next) => {
    if (!c.req.path.endsWith('/photo')) c.header('Cache-Control', 'no-store');
    await next();
  });

  // Catalogue public / membre : JWT optionnel (si fourni et valide, inclut statuts d'adhésion et masquage des suspensions).
  router.get('/', async c => {
    const header = c.req.header('Authorization');
    const token = header?.startsWith('Bearer ') ? header.slice(7) : '';
    let userId: string | undefined;
    if (token) {
      try {
        userId = await verifyIdentity(token);
      } catch (error) {
        if (error instanceof ServiceUnavailableError) throw error;
        return c.json({ error: 'Votre session a expiré. Reconnectez-vous.' }, 401);
      }
    }
    return c.json(await listMobileCommunities(pool, userId));
  });

  // Photo de profil facultative d'une communauté active (lecture publique comme les miniatures Breakfast).
  router.on(['GET', 'HEAD'], '/:id/photo', async c => {
    const community = await findCommunityById(pool, c.req.param('id'));
    if (!community || community.status !== 'active') {
      return c.json({ error: 'Photo introuvable.' }, 404);
    }
    return (await serveCommunityPhoto(c.req.raw, r2, community.photo_key))
      ?? c.json({ error: 'Photo introuvable.' }, 404);
  });

  // Authentification mobile obligatoire pour toutes les actions et conversations de communauté.
  router.use('/:id/*', async (c, next) => {
    const header = c.req.header('Authorization');
    const token = header?.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token) return c.json({ error: 'Votre session a expiré. Reconnectez-vous.' }, 401);
    try {
      c.set('userId', await verifyIdentity(token));
    } catch (error) {
      if (error instanceof ServiceUnavailableError) throw error;
      return c.json({ error: 'Votre session a expiré. Reconnectez-vous.' }, 401);
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
      if (c.req.header('X-Koinonia-Client') !== 'mobile') {
        return c.json({ error: 'Requête non autorisée.' }, 403);
      }
      const origin = c.req.header('Origin');
      if (origin && !config.origins.includes(origin)) {
        return c.json({ error: 'Origine non autorisée.' }, 403);
      }
    }
    await next();
  });

  router.post('/:id/join', async c => {
    try {
      const status = await requestJoinCommunity(pool, c.req.param('id'), c.get('userId')!);
      return c.json({ communityId: c.req.param('id'), status }, status === 'pending' ? 201 : 200);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  router.delete('/:id/membership', async c => {
    const removed = await leaveCommunityOrCancelRequest(pool, c.req.param('id'), c.get('userId')!);
    if (!removed) return c.json({ error: 'Adhésion introuvable ou non modifiable.' }, 404);
    return c.json({ removed: true });
  });

  router.patch('/:id/notifications', async c => {
    const parsed = notificationsSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Paramètre de notification invalide.' }, 400);
    try {
      const enabled = await setMobileCommunityNotifications(pool, c.req.param('id'), c.get('userId')!, parsed.data.enabled);
      return c.json({ enabled });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  router.get('/:id/messages', async c => {
    try {
      return c.json(await listMobileMessagesForMember(pool, c.req.param('id'), c.get('userId')!));
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  router.post('/:id/messages', async c => {
    const parsed = messageSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? 'Message invalide.' }, 400);
    try {
      const item = await postMobileMessageFromMember(pool, c.req.param('id'), c.get('userId')!, parsed.data.body);
      return c.json({ item }, 201);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  return router;
}
