import { Hono } from 'hono';
import { z } from 'zod';
import type { Config } from './config.js';
import type { Database } from './db.js';
import type { AdminAuth } from './admin-auth.js';
import { type Admin, adminInput, adminPermissions, findAdmin, newPasswordInput, publicAdmin, temporaryPassword } from './admin.js';
import { adminBreakfastRoutes } from './breakfast-routes.js';
import { adminCommunitiesRoutes, adminMembershipsRoutes, adminMembersRoutes } from './admin-community-routes.js';
import { adminEventsRoutes } from './admin-events-routes.js';
import { adminFacebookRoutes } from './admin-facebook-routes.js';
import { adminSuggestionsRoutes } from './suggestion-routes.js';
import { adminLibraryRoutes } from './library-routes.js';
import { createR2Storage, type R2Storage } from './r2.js';
import { adminMediaRoutes } from './media-routes.js';
import type { ZernioSdkLike } from './zernio.js';

type Services = { config: Config; pool: Database; auth?: AdminAuth; r2?: R2Storage | null; zernioClient?: ZernioSdkLike | null };
type Context = { Variables: { admin: Admin } };

export function adminRoutes({ config, pool, auth, r2, zernioClient }: Services) {
  const router = new Hono<Context>();
  router.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (!auth) return c.json({ code: 'ADMIN_NOT_CONFIGURED', message: 'L’administration n’est pas encore configurée.' }, 503);
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
      if (!config.origins.includes(c.req.header('Origin') ?? '')) return c.json({ error: 'Origine non autorisée.' }, 403);
      const contentType = c.req.header('Content-Type') ?? '';
      const allowsMultipart = /^\/api\/admin\/(?:breakfasts|library)(?:\/|$)/.test(c.req.path);
      const streamsMedia = c.req.method === 'POST' && c.req.path === '/api/admin/media' && contentType === 'application/octet-stream';
      const validType = contentType.startsWith('application/json') || streamsMedia || (allowsMultipart && contentType.startsWith('multipart/form-data'));
      if (!validType && c.req.method !== 'DELETE') return c.json({ error: 'Format de requête invalide.' }, 415);
    }
    await next();
  });

  router.on(['GET', 'POST'], '/auth/*', async c => {
    const path = c.req.path.slice('/api/admin/auth'.length);
    const expectedMethod = {
      '/sign-in/email': 'POST', '/get-session': 'GET', '/sign-out': 'POST', '/change-password': 'POST',
    }[path];
    if (expectedMethod !== c.req.method) return c.json({ error: 'Action indisponible.' }, 404);
    let body: unknown = c.req.method === 'POST' ? await c.req.json().catch(() => null) : undefined;
    let changingAdmin: Admin | undefined;
    if (path === '/sign-in/email') {
      const parsed = z.object({ email: z.email(), password: z.string().min(1).max(128), rememberMe: z.boolean().optional() }).strict().safeParse(body);
      if (!parsed.success) return c.json({ message: 'Vérifiez votre adresse e-mail et votre mot de passe.' }, 400);
      body = parsed.data;
    }
    if (path === '/change-password') {
      const parsed = newPasswordInput.safeParse(body);
      if (!parsed.success) return c.json({ message: 'Choisissez un nouveau mot de passe différent, de 12 à 128 caractères.' }, 400);
      const session = await auth!.api.getSession({ headers: c.req.raw.headers });
      changingAdmin = session?.user ? await findAdmin(pool, session.user.id) : undefined;
      if (!changingAdmin?.active) return c.json({ message: 'Connectez-vous à l’administration pour continuer.' }, 401);
      body = { ...parsed.data, revokeOtherSessions: true };
    }
    const headers = new Headers(c.req.raw.headers);
    headers.delete('Content-Length');
    const request = new Request(c.req.url, { method: c.req.method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const response = await auth!.handler(request);
    if (path === '/change-password' && response.ok && changingAdmin) {
      await pool.query('UPDATE koinonia_admin_auth_users SET must_change_password = false WHERE id = $1 AND NOT COALESCE(banned, false)', [changingAdmin.user_id]);
    }
    return response;
  });

  router.use('*', async (c, next) => {
    // Seul le cookie de l'instance admin est accepté. Un JWT mobile ne donne aucun accès ici.
    const session = await auth!.api.getSession({ headers: c.req.raw.headers });
    if (!session?.user) return c.json({ code: 'ADMIN_SESSION_REQUIRED', error: 'Connectez-vous à l’administration pour continuer.' }, 401);
    const admin = await findAdmin(pool, session.user.id);
    if (!admin?.active) return c.json({ error: 'Accès réservé à l’administration.' }, 403);
    c.set('admin', admin);
    if (c.req.path !== '/api/admin/me' && admin.must_change_password) {
      return c.json({ error: 'Changez votre mot de passe pour continuer.', code: 'PASSWORD_CHANGE_REQUIRED' }, 403);
    }
    await next();
  });
  router.get('/me', c => c.json(publicAdmin(c.get('admin'))));
  router.use('/users', async (c, next) => {
    if (!adminPermissions(c.get('admin').role).includes('admins:manage')) return c.json({ error: 'Vous ne pouvez pas gérer les comptes administratifs.' }, 403);
    await next();
  });
  router.get('/users', async c => {
    const result = await pool.query('SELECT id AS user_id, email, name, role, must_change_password, NOT COALESCE(banned, false) AS active FROM koinonia_admin_auth_users ORDER BY created_at DESC LIMIT 100', [], { retryRead: true });
    return c.json(result.rows.map(row => ({ ...publicAdmin(row as Admin), active: row.active })));
  });
  router.post('/users', async c => {
    const parsed = adminInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Vérifiez le nom, l’adresse e-mail et le rôle.' }, 400);
    const { email, name, role } = parsed.data;
    const communityIds = [...new Set(parsed.data.communityIds ?? [])];
    if (communityIds.length) {
      const communities = await pool.query(
        'SELECT id FROM koinonia_communities WHERE id = ANY($1::text[])',
        [communityIds], { retryRead: true },
      );
      if (communities.rows.length !== communityIds.length) {
        return c.json({ error: 'Une communauté sélectionnée est introuvable.' }, 400);
      }
    }
    const password = temporaryPassword();
    let created;
    try {
      created = await auth!.api.createUser({ body: { email, name, role, password, data: { createdBy: c.get('admin').user_id } } });
    } catch (error) {
      if (typeof error === 'object' && error && 'body' in error && (error.body as { code?: string })?.code === 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL') {
        return c.json({ error: 'Un compte administratif possède déjà cette adresse.' }, 409);
      }
      throw error;
    }
    let communityAssignmentPending = false;
    if (communityIds.length) {
      try {
        await pool.query(
          `INSERT INTO koinonia_community_admins (community_id, admin_user_id, assigned_by)
           SELECT id, $2, $3 FROM unnest($1::text[]) AS ids(id)`,
          [communityIds, created.user.id, c.get('admin').user_id],
        );
      } catch {
        // Le compte existe. Restituer son mot de passe temporaire pour que l’administrateur puisse relancer l’affectation.
        communityAssignmentPending = true;
      }
    }
    return c.json({ id: created.user.id, email, name, role, temporaryPassword: password, mustChangePassword: true,
      ...(communityAssignmentPending && { communityAssignmentPending }) }, 201);
  });
  const storage = r2 === undefined ? createR2Storage(config) : r2;
  router.route('/media', adminMediaRoutes(storage, pool));
  router.route('/breakfasts', adminBreakfastRoutes({ config, pool, r2: storage, zernioClient }));
  router.route('/facebook', adminFacebookRoutes({ config, pool, r2: storage, zernioClient }));
  router.route('/communities', adminCommunitiesRoutes({ pool, r2: storage }));
  router.route('/memberships', adminMembershipsRoutes({ pool }));
  router.route('/members', adminMembersRoutes({ pool }));
  router.route('/events', adminEventsRoutes({ pool, r2: storage }));
  router.route('/suggestions', adminSuggestionsRoutes({ pool, r2: storage }));
  router.route('/library', adminLibraryRoutes({ pool, r2: storage, dataDir: config.DATA_DIR }));
  return router;
}
