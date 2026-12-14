import { Hono, type Context as HonoContext } from 'hono';
import { z } from 'zod';
import type { Config } from './config.js';
import type { Database } from './db.js';
import type { createIdentityVerifier } from './identity.js';
import type { R2Storage } from './r2.js';
import { ServiceUnavailableError } from './service-errors.js';
import {
  CommunityDomainError,
  deleteCommunityMessageByMemberOrModerator,
  findCommunityById,
  leaveCommunityOrCancelRequest,
  listCommunityMembersForModerator,
  listMobileCommunities,
  listMobileMessagesForMember,
  moderateCommunityMember,
  pinCommunityMessageByModerator,
  postMobileMessageFromMember,
  postMobileVoiceMessageFromMember,
  requestJoinCommunity,
  serveCommunityMessageAudio,
  serveCommunityPhoto,
  setCommunityReadOnlyByModerator,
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

  router.post('/:id/voice', async c => {
    const body = await c.req.parseBody().catch(() => null);
    const file = body?.audio;
    if (!file || typeof file === 'string' || typeof (file as File).arrayBuffer !== 'function') {
      return c.json({ error: 'Fichier audio manquant.' }, 400);
    }
    const audioFile = file as File;
    const durationRaw = typeof body?.durationMs === 'string' ? Number.parseInt(body.durationMs, 10) : undefined;
    const caption = typeof body?.caption === 'string' ? body.caption : undefined;
    try {
      const bytes = new Uint8Array(await audioFile.arrayBuffer());
      const item = await postMobileVoiceMessageFromMember(
        pool,
        r2,
        c.req.param('id'),
        c.get('userId')!,
        bytes,
        audioFile.type || 'audio/mp4',
        Number.isFinite(durationRaw) ? durationRaw : undefined,
        caption,
      );
      return c.json({ item }, 201);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  router.on(['GET', 'HEAD'], '/:id/messages/:messageId/audio', async c => {
    try {
      // Vérifie d'abord que l'utilisateur est membre actif de la communauté.
      await listMobileMessagesForMember(pool, c.req.param('id'), c.get('userId')!);
      return (await serveCommunityMessageAudio(pool, r2, c.req.param('id'), c.req.param('messageId'), c.req.raw))
        ?? c.json({ error: 'Message vocal introuvable.' }, 404);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  router.delete('/:id/messages/:messageId', async c => {
    try {
      const removed = await deleteCommunityMessageByMemberOrModerator(
        pool,
        r2,
        c.req.param('id'),
        c.get('userId')!,
        c.req.param('messageId'),
      );
      if (!removed) return c.json({ error: 'Message introuvable.' }, 404);
      return c.json({ deleted: true });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  router.patch('/:id/messages/:messageId/pin', async c => {
    const parsed = z.object({ pinned: z.boolean() }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Paramètre invalide.' }, 400);
    try {
      const item = await pinCommunityMessageByModerator(
        pool,
        c.req.param('id'),
        c.get('userId')!,
        c.req.param('messageId'),
        parsed.data.pinned,
      );
      return c.json({ item });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  router.get('/:id/members', async c => {
    try {
      return c.json(await listCommunityMembersForModerator(pool, c.req.param('id'), c.get('userId')!));
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  router.patch('/:id/members/:targetUserId', async c => {
    const parsed = z.object({
      status: z.enum(['member', 'rejected', 'suspended']),
      reason: z.string().trim().max(400).optional(),
    }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Décision invalide.' }, 400);
    try {
      const item = await moderateCommunityMember(
        pool,
        c.req.param('id'),
        c.get('userId')!,
        c.req.param('targetUserId'),
        parsed.data.status,
        parsed.data.reason ?? '',
      );
      return c.json({ item });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  router.patch('/:id/settings', async c => {
    const parsed = z.object({ readOnly: z.boolean() }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Paramètre invalide.' }, 400);
    try {
      const readOnly = await setCommunityReadOnlyByModerator(
        pool,
        c.req.param('id'),
        c.get('userId')!,
        parsed.data.readOnly,
      );
      return c.json({ readOnly });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  return router;
}
