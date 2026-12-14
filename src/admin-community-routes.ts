import { Hono, type Context as HonoContext } from 'hono';
import { z } from 'zod';
import { adminPermissions, type Admin } from './admin.js';
import type { Database } from './db.js';
import type { R2Storage } from './r2.js';
import {
  canAdministerCommunity,
  canManageAllCommunities,
  COMMUNITY_CATEGORIES,
  CommunityDomainError,
  createCommunity,
  decideMembership,
  deleteCommunity,
  deleteCommunityMessage,
  findCommunityById,
  isValidCommunityColor,
  listAdminCommunities,
  listAdminMemberships,
  listAssignableCommunityAdmins,
  listCommunityMessages,
  listPlatformMembers,
  postAdminCommunityMessage,
  removeMemberFromCommunity,
  resolveCommunityPhotoKey,
  serveCommunityMessageAudio,
  serveCommunityPhoto,
  setMemberCommunityRole,
  setPlatformMemberStatus,
  updateCommunity,
} from './communities-repository.js';

type Context = { Variables: { admin: Admin } };

const communitySchema = z.object({
  id: z.string().trim().min(2).max(60).optional(),
  name: z.string().trim().min(3, 'Le nom doit contenir au moins 3 caractères.').max(120),
  description: z.string().trim().max(1000),
  category: z.enum(COMMUNITY_CATEGORIES),
  color: z.string().trim().refine(isValidCommunityColor, 'Couleur de communauté invalide.'),
  photo: z.string().min(1).max(1024).nullable().optional(),
  readOnly: z.boolean(),
  status: z.enum(['active', 'suspended']),
  assignedAdminIds: z.array(z.string().trim().min(1)).max(20).optional(),
});

const updateCommunitySchema = communitySchema.partial();
const createCommunitySchema = communitySchema.extend({
  description: communitySchema.shape.description.default(''),
  category: communitySchema.shape.category.default('Prière'),
  color: communitySchema.shape.color.default('mint'),
  readOnly: communitySchema.shape.readOnly.default(false),
  status: communitySchema.shape.status.default('active'),
});

const decisionSchema = z.object({
  status: z.enum(['member', 'rejected', 'suspended', 'pending']),
  reason: z.string().trim().max(400).optional(),
});

const roleSchema = z.object({ role: z.enum(['member', 'moderator']) }).strict();
const membershipUpdateSchema = z.union([decisionSchema.strict(), roleSchema]);

async function hasMembership(pool: Database, admin: Admin, communityId: string, userId: string) {
  if (canManageAllCommunities(admin)) return true;
  const result = await pool.query(
    'SELECT 1 FROM koinonia_community_members WHERE community_id = $1 AND user_id = $2',
    [communityId, userId], { retryRead: true },
  );
  return result.rows.length > 0;
}


const addMemberSchema = z.object({
  userId: z.string().trim().min(1),
});

const messageSchema = z.object({
  body: z.string().trim().min(1, 'Écrivez un message.').max(2000),
});

function domainErrorResponse(c: HonoContext<Context>, error: unknown) {
  if (error instanceof CommunityDomainError) {
    return c.json({ error: error.message }, error.status as 400 | 403 | 404 | 409);
  }
  throw error;
}

export function adminCommunitiesRoutes({ pool, r2 = null }: { pool: Database; r2?: R2Storage | null }) {
  const router = new Hono<Context>();

  router.use('*', async (c, next) => {
    const perms = adminPermissions(c.get('admin').role);
    if (!perms.includes('communities:write') && !perms.includes('communities:manage')) {
      return c.json({ error: 'Accès aux communautés refusé.' }, 403);
    }
    await next();
  });

  router.get('/', async c => c.json(await listAdminCommunities(pool, c.get('admin'))));

  router.get('/admins/assignable', async c => {
    if (!canManageAllCommunities(c.get('admin'))) {
      return c.json({ error: 'Permission insuffisante.' }, 403);
    }
    return c.json(await listAssignableCommunityAdmins(pool));
  });

  router.post('/', async c => {
    const admin = c.get('admin');
    if (!canManageAllCommunities(admin)) {
      return c.json({ error: 'Seuls les administrateurs peuvent créer une communauté.' }, 403);
    }
    const parsed = createCommunitySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? 'Données invalides.' }, 400);
    try {
      const { photo, ...rest } = parsed.data;
      const photoKey = await resolveCommunityPhotoKey(r2, photo);
      const created = await createCommunity(pool, { ...rest, photoKey }, admin.user_id);
      return c.json({ item: created }, 201);
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  const requireScope = async (c: HonoContext<Context>) => {
    const id = c.req.param('id')!;
    const current = await findCommunityById(pool, id);
    if (!current) return { error: c.json({ error: 'Communauté introuvable.' }, 404) };
    if (!(await canAdministerCommunity(pool, c.get('admin'), current.id))) {
      return { error: c.json({ error: 'Vous n’êtes pas affecté à cette communauté.' }, 403) };
    }
    return { current };
  };

  router.on(['GET', 'HEAD'], '/:id/photo', async c => {
    const scoped = await requireScope(c);
    if ('error' in scoped) return scoped.error;
    return (await serveCommunityPhoto(c.req.raw, r2, scoped.current.photo_key, { private: true }))
      ?? c.json({ error: 'Photo introuvable.' }, 404);
  });

  const handleUpdate = async (c: HonoContext<Context>) => {
    const scoped = await requireScope(c);
    if ('error' in scoped) return scoped.error;
    const admin = c.get('admin');
    if (!adminPermissions(admin.role).includes('communities:edit')) {
      return c.json({ error: 'La configuration de la communauté est réservée à ses administrateurs.' }, 403);
    }
    const parsed = updateCommunitySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? 'Données invalides.' }, 400);
    const allowPrivileged = canManageAllCommunities(admin);
    if (!allowPrivileged && (parsed.data.status !== undefined || parsed.data.assignedAdminIds !== undefined)) {
      return c.json({ error: 'Seuls les administrateurs peuvent suspendre une communauté ou affecter des responsables.' }, 403);
    }
    try {
      const { photo, ...rest } = parsed.data;
      const photoKey = await resolveCommunityPhotoKey(r2, photo);
      const updated = await updateCommunity(pool, scoped.current, { ...rest, photoKey }, admin.user_id, allowPrivileged);
      return c.json({ item: updated });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  };

  router.put('/:id', handleUpdate);
  router.patch('/:id', handleUpdate);

  router.delete('/:id', async c => {
    const admin = c.get('admin');
    if (!canManageAllCommunities(admin)) {
      return c.json({ error: 'Seuls les administrateurs peuvent supprimer une communauté.' }, 403);
    }
    try {
      const deleted = await deleteCommunity(pool, c.req.param('id').trim().toLowerCase());
      if (!deleted) return c.json({ error: 'Communauté introuvable.' }, 404);
      return c.json({ deleted: true, id: c.req.param('id') });
    } catch (error) {
      if ((error as { code?: string }).code === '23503') {
        return c.json({ error: 'Déplacez ou supprimez les événements rattachés avant de supprimer cette communauté.' }, 409);
      }
      throw error;
    }
  });

  router.get('/:id/members', async c => {
    const scoped = await requireScope(c);
    if ('error' in scoped) return scoped.error;
    return c.json(await listAdminMemberships(pool, c.get('admin'), scoped.current.id));
  });

  router.post('/:id/members', async c => {
    if (!adminPermissions(c.get('admin').role).includes('members:manage')) {
      return c.json({ error: 'L’ajout depuis le répertoire global est réservé à l’administration.' }, 403);
    }
    const scoped = await requireScope(c);
    if ('error' in scoped) return scoped.error;
    const parsed = addMemberSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Identifiant membre invalide.' }, 400);
    const exists = await pool.query('SELECT user_id FROM koinonia_profiles WHERE user_id = $1', [parsed.data.userId]);
    if (!exists.rows.length) return c.json({ error: 'Profil membre introuvable.' }, 404);
    const item = await decideMembership(pool, scoped.current.id, parsed.data.userId, 'member', c.get('admin').user_id, '');
    return c.json({ item }, 201);
  });

  router.patch('/:id/members/:userId', async c => {
    const scoped = await requireScope(c);
    if ('error' in scoped) return scoped.error;
    const input = membershipUpdateSchema.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: 'Modification d’adhésion invalide.' }, 400);
    const admin = c.get('admin');
    const userId = c.req.param('userId');
    const change = input.data;
    if ('role' in change && !adminPermissions(admin.role).includes('communities:edit')) {
      return c.json({ error: 'Seuls les administrateurs de la communauté peuvent nommer des modérateurs.' }, 403);
    }
    if (!(await hasMembership(pool, admin, scoped.current.id, userId))) {
      return c.json({ error: 'Adhésion introuvable dans cette communauté.' }, 404);
    }
    try {
      const item = 'role' in change
        ? await setMemberCommunityRole(pool, scoped.current.id, userId, change.role)
        : await decideMembership(pool, scoped.current.id, userId, change.status, admin.user_id, change.reason ?? '');
      return c.json({ item });
    } catch (error) {
      return domainErrorResponse(c, error);
    }
  });

  router.delete('/:id/members/:userId', async c => {
    const scoped = await requireScope(c);
    if ('error' in scoped) return scoped.error;
    const removed = await removeMemberFromCommunity(pool, scoped.current.id, c.req.param('userId'));
    if (!removed) return c.json({ error: 'Membre introuvable dans cette communauté.' }, 404);
    return c.json({ deleted: true });
  });

  router.get('/:id/messages', async c => {
    const scoped = await requireScope(c);
    if ('error' in scoped) return scoped.error;
    return c.json(await listCommunityMessages(pool, scoped.current.id, undefined, 100, true));
  });

  router.on(['GET', 'HEAD'], '/:id/messages/:messageId/audio', async c => {
    const scoped = await requireScope(c);
    if ('error' in scoped) return scoped.error;
    return (await serveCommunityMessageAudio(pool, r2, scoped.current.id, c.req.param('messageId'), c.req.raw))
      ?? c.json({ error: 'Message vocal introuvable.' }, 404);
  });

  router.post('/:id/messages', async c => {
    const scoped = await requireScope(c);
    if ('error' in scoped) return scoped.error;
    const parsed = messageSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? 'Message invalide.' }, 400);
    const message = await postAdminCommunityMessage(pool, scoped.current.id, c.get('admin'), parsed.data.body);
    return c.json({ item: message }, 201);
  });

  router.delete('/:id/messages/:messageId', async c => {
    const scoped = await requireScope(c);
    if ('error' in scoped) return scoped.error;
    const removed = await deleteCommunityMessage(pool, scoped.current.id, c.req.param('messageId'));
    if (!removed) return c.json({ error: 'Message introuvable.' }, 404);
    return c.json({ deleted: true });
  });

  return router;
}

export function adminMembershipsRoutes({ pool }: { pool: Database }) {
  const router = new Hono<Context>();

  router.use('*', async (c, next) => {
    const perms = adminPermissions(c.get('admin').role);
    if (!perms.includes('communities:write') && !perms.includes('communities:manage')) {
      return c.json({ error: 'Accès aux adhésions refusé.' }, 403);
    }
    await next();
  });

  router.get('/', async c => {
    const communityId = c.req.query('communityId')?.trim().toLowerCase() || undefined;
    return c.json(await listAdminMemberships(pool, c.get('admin'), communityId));
  });

  router.patch('/:communityId/:userId', async c => {
    const communityId = c.req.param('communityId').trim().toLowerCase();
    const userId = c.req.param('userId');
    const admin = c.get('admin');
    if (!(await canAdministerCommunity(pool, admin, communityId))) {
      return c.json({ error: 'Vous n’êtes pas affecté à cette communauté.' }, 403);
    }
    const community = await findCommunityById(pool, communityId);
    if (!community) return c.json({ error: 'Communauté introuvable.' }, 404);
    const parsed = decisionSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Décision invalide.' }, 400);
    if (!(await hasMembership(pool, admin, community.id, userId))) {
      return c.json({ error: 'Adhésion introuvable dans cette communauté.' }, 404);
    }
    const item = await decideMembership(pool, community.id, userId, parsed.data.status, admin.user_id, parsed.data.reason ?? '');
    return c.json({ item });
  });

  return router;
}

export function adminMembersRoutes({ pool }: { pool: Database }) {
  const router = new Hono<Context>();

  router.use('*', async (c, next) => {
    const perms = adminPermissions(c.get('admin').role);
    if (!perms.includes('members:manage') && !perms.includes('communities:manage')) {
      return c.json({ error: 'Accès à la liste globale des membres refusé.' }, 403);
    }
    await next();
  });

  router.get('/', async c => c.json(await listPlatformMembers(pool)));

  router.patch('/:userId/status', async c => {
    const parsed = z.object({ status: z.enum(['active', 'suspended']) }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Statut membre invalide.' }, 400);
    const updated = await setPlatformMemberStatus(pool, c.req.param('userId'), parsed.data.status);
    if (!updated) return c.json({ error: 'Membre introuvable.' }, 404);
    return c.json({ userId: c.req.param('userId'), status: parsed.data.status });
  });

  return router;
}
