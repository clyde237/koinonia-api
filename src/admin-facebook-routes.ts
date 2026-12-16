import { Hono } from 'hono';
import { z } from 'zod';
import { adminPermissions, type Admin } from './admin.js';
import { queryDbBreakfastById } from './breakfasts-repository.js';
import type { Config } from './config.js';
import type { Database } from './db.js';
import {
  cancelFacebookPublication,
  deleteFacebookPublication,
  FacebookPublicationError,
  insertManualFacebookPublication,
  listFacebookPublications,
  publishBreakfastToFacebook,
  resolveConfiguredTarget,
  saveFacebookSettings,
} from './facebook-repository.js';
import type { R2Storage } from './r2.js';
import {
  createFacebookPost,
  createZernioClient,
  discoverFacebookAccountsAndPages,
  fetchFacebookPageAnalytics,
  selectZernioFacebookPage,
  ZernioIntegrationError,
  type FacebookAnalyticsReport,
  type ZernioSdkLike,
} from './zernio.js';

type Context = { Variables: { admin: Admin } };

const selectPageSchema = z.object({
  accountId: z.string().trim().min(1, 'Sélectionnez un compte Facebook Zernio.'),
  pageId: z.string().trim().min(1, 'Sélectionnez une page Facebook.'),
}).strict();

const publishPostSchema = z.object({
  content: z.string().trim().max(60_000).optional(),
  breakfastId: z.string().trim().min(1).max(120).optional(),
  publishBothFormats: z.boolean().optional(),
  pageId: z.string().trim().min(1).max(120).optional(),
  scheduledFor: z.string().trim().min(1).max(64).optional(),
  imageUrl: z.url().optional(),
}).strict();

const analyticsDateSchema = z.object({
  fromDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  toDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

function isoDateDaysAgo(days: number): string {
  const d = new Date(Date.now() - days * 86_400_000);
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Africa/Douala' }).format(d);
}

export function adminFacebookRoutes(services: {
  config: Config;
  pool: Database;
  r2?: R2Storage | null;
  zernioClient?: ZernioSdkLike | null;
}) {
  const { config, pool, r2 = null } = services;
  const router = new Hono<Context>();

  const resolveClient = (): ZernioSdkLike | null => {
    if (services.zernioClient !== undefined) return services.zernioClient;
    return config.ZERNIO_API_KEY ? createZernioClient(config.ZERNIO_API_KEY) : null;
  };

  router.use('*', async (c, next) => {
    const perms = adminPermissions(c.get('admin').role);
    if (!perms.includes('breakfasts:share') && !perms.includes('admins:manage')) {
      return c.json({ error: 'Accès à la diffusion Facebook refusé.' }, 403);
    }
    await next();
  });

  router.get('/status', async c => {
    const client = resolveClient();
    if (!client) {
      return c.json({
        configured: false,
        connected: false,
        hasAnalyticsAccess: false,
        accounts: [],
        pages: [],
        selectedAccount: null,
        selectedPageId: null,
        selectedPageName: null,
      });
    }
    try {
      const refresh = c.req.query('refresh') === '1';
      const { discovery } = await resolveConfiguredTarget(pool, config, client, refresh);
      return c.json(discovery);
    } catch (error) {
      if (error instanceof ZernioIntegrationError) {
        return c.json({ error: error.message, code: error.code }, error.statusCode as 400 | 401 | 403 | 429 | 502);
      }
      throw error;
    }
  });

  router.put('/page', async c => {
    const client = resolveClient();
    if (!client) {
      return c.json({ error: 'Le service de diffusion Facebook n’est pas encore configuré sur le serveur.' }, 400);
    }
    const parsed = selectPageSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || 'Données invalides.' }, 400);
    }
    const { accountId, pageId } = parsed.data;
    try {
      const selected = await selectZernioFacebookPage(client, accountId, pageId);
      let pageName = selected.name;
      if (pageName === pageId) {
        const discovery = await discoverFacebookAccountsAndPages(client, accountId, pageId);
        pageName = discovery.pages.find(p => p.id === pageId)?.name ?? pageName;
      }
      const saved = await saveFacebookSettings(pool, {
        accountId,
        pageId,
        pageName,
        adminUserId: c.get('admin').user_id,
      });
      return c.json(saved);
    } catch (error) {
      if (error instanceof ZernioIntegrationError) {
        return c.json({ error: error.message, code: error.code }, error.statusCode as 400 | 401 | 403 | 429 | 502);
      }
      throw error;
    }
  });

  router.get('/publications', async c => {
    const items = await listFacebookPublications(pool, 50, resolveClient());
    return c.json({ items });
  });

  router.post('/publications/:id/cancel', async c => {
    const publicationId = c.req.param('id')?.trim();
    if (!publicationId) {
      return c.json({ error: 'Identifiant de diffusion invalide.' }, 400);
    }
    const client = resolveClient();
    try {
      const publication = await cancelFacebookPublication(pool, client, publicationId);
      return c.json({ publication });
    } catch (error) {
      if (error instanceof FacebookPublicationError) {
        return c.json({ error: error.message }, error.statusCode as 400 | 404 | 409);
      }
      if (error instanceof ZernioIntegrationError) {
        return c.json({ error: error.message, code: error.code }, error.statusCode as 400 | 401 | 403 | 429 | 502);
      }
      throw error;
    }
  });

  router.delete('/publications/:id', async c => {
    const publicationId = c.req.param('id')?.trim();
    if (!publicationId) {
      return c.json({ error: 'Identifiant de diffusion invalide.' }, 400);
    }
    const client = resolveClient();
    try {
      await deleteFacebookPublication(pool, client, publicationId);
      return c.json({ ok: true });
    } catch (error) {
      if (error instanceof FacebookPublicationError) {
        return c.json({ error: error.message }, error.statusCode as 400 | 404 | 409);
      }
      if (error instanceof ZernioIntegrationError) {
        return c.json({ error: error.message, code: error.code }, error.statusCode as 400 | 401 | 403 | 429 | 502);
      }
      throw error;
    }
  });

  router.post('/posts', async c => {
    const client = resolveClient();
    if (!client) {
      return c.json({ error: 'Le service de diffusion Facebook n’est pas encore configuré sur le serveur.' }, 400);
    }
    const parsed = publishPostSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || 'Contenu de publication invalide.' }, 400);
    }

    const input = parsed.data;
    const admin = c.get('admin');

    if (input.breakfastId && input.publishBothFormats) {
      const row = await queryDbBreakfastById(pool, input.breakfastId);
      if (!row) return c.json({ error: 'Breakfast introuvable.' }, 404);
      if (row.status !== 'published') {
        return c.json({ error: 'Publiez d’abord ce Breakfast sur l’application avant sa diffusion Facebook en double format.' }, 400);
      }
      const summary = await publishBreakfastToFacebook({
        pool,
        config,
        r2,
        row,
        zernioClient: client,
        adminUserId: admin.user_id,
        force: true,
      });
      const failed = summary.publications.filter(p => p.status === 'failed');
      if (failed.length === summary.publications.length && summary.message) {
        return c.json({ error: summary.message, publications: summary.publications }, 502);
      }
      return c.json({ publications: summary.publications, message: summary.message }, 201);
    }

    if (!input.content?.trim()) {
      return c.json({ error: 'Rédigez un message avant de publier sur Facebook.' }, 400);
    }

    if (input.scheduledFor && Number.isNaN(Date.parse(input.scheduledFor))) {
      return c.json({ error: 'Date de programmation invalide.' }, 400);
    }

    try {
      const { discovery } = await resolveConfiguredTarget(pool, config, client);
      if (!discovery.connected || !discovery.selectedAccount) {
        return c.json({ error: 'Aucune page Facebook connectée sur le service de diffusion.' }, 400);
      }
      const targetPageId = input.pageId || discovery.selectedPageId;
      const outcome = await createFacebookPost(client, {
        accountId: discovery.selectedAccount.accountId,
        pageId: targetPageId,
        content: input.content.trim(),
        ...(input.imageUrl ? { mediaItems: [{ type: 'image', url: input.imageUrl }] } : {}),
        ...(input.scheduledFor ? { scheduledFor: input.scheduledFor, timezone: 'Africa/Douala' } : {}),
      });

      const saved = await insertManualFacebookPublication(pool, {
        breakfastId: input.breakfastId ?? null,
        formatKind: 'manual',
        zernioPostId: outcome.zernioPostId,
        accountId: discovery.selectedAccount.accountId,
        pageId: targetPageId,
        platformPostId: outcome.platformPostId,
        platformPostUrl: outcome.platformPostUrl,
        content: input.content.trim(),
        mediaType: input.imageUrl ? 'image' : 'none',
        status: outcome.status,
        scheduledFor: outcome.scheduledFor,
        publishedAt: outcome.publishedAt ?? (outcome.status === 'published' ? new Date().toISOString() : null),
        createdBy: admin.user_id,
      });
      return c.json({ publications: [saved] }, 201);
    } catch (error) {
      if (error instanceof ZernioIntegrationError) {
        return c.json({ error: error.message, code: error.code }, error.statusCode as 400 | 401 | 403 | 429 | 502);
      }
      throw error;
    }
  });

  router.post('/breakfasts/:id/publish', async c => {
    const client = resolveClient();
    if (!client) {
      return c.json({ error: 'Le service de diffusion Facebook n’est pas encore configuré sur le serveur.' }, 400);
    }
    const row = await queryDbBreakfastById(pool, c.req.param('id'));
    if (!row) return c.json({ error: 'Breakfast introuvable.' }, 404);
    if (row.status !== 'published') {
      return c.json({ error: 'Publiez d’abord ce Breakfast avant de le diffuser sur Facebook.' }, 400);
    }
    const body = await c.req.json().catch(() => ({})) as { force?: boolean };
    const summary = await publishBreakfastToFacebook({
      pool,
      config,
      r2,
      row,
      zernioClient: client,
      adminUserId: c.get('admin').user_id,
      force: Boolean(body?.force),
    });
    return c.json({ summary, publications: summary.publications });
  });

  router.get('/analytics', async c => {
    if (!adminPermissions(c.get('admin').role).includes('admins:manage')) {
      return c.json({ error: 'Accès réservé aux administrateurs.' }, 403);
    }
    const queryParsed = analyticsDateSchema.safeParse({
      fromDate: c.req.query('fromDate'),
      toDate: c.req.query('toDate'),
    });
    if (!queryParsed.success) {
      return c.json({ error: 'Plage de dates invalide (format attendu : AAAA-MM-JJ).' }, 400);
    }
    const fromDate = queryParsed.data.fromDate || isoDateDaysAgo(29);
    const toDate = queryParsed.data.toDate || isoDateDaysAgo(0);
    const client = resolveClient();
    if (!client) {
      const report: FacebookAnalyticsReport = {
        configured: false,
        connected: false,
        analyticsAvailable: false,
        unavailableReason: 'not_configured',
        message: 'Le service de diffusion Facebook n’est pas encore configuré sur le serveur.',
        dateRange: { from: fromDate, to: toDate },
        kpis: {
          pageViews: 0,
          mediaViews: 0,
          uniqueReach: 0,
          postEngagements: 0,
          videoViews: 0,
          followers: 0,
          followersGained: 0,
          followersLost: 0,
          followerGrowth: 0,
          followerGrowthPercentage: 0,
        },
        metrics: {},
        followerTimeline: [],
        posts: [],
        demographics: { countries: [], cities: [] },
        unavailableMetrics: [],
      };
      return c.json(report);
    }

    try {
      const { discovery } = await resolveConfiguredTarget(pool, config, client);
      const report = await fetchFacebookPageAnalytics(client, discovery, { fromDate, toDate });
      return c.json(report);
    } catch (error) {
      if (error instanceof ZernioIntegrationError) {
        return c.json({ error: error.message, code: error.code }, error.statusCode as 400 | 401 | 403 | 429 | 502);
      }
      throw error;
    }
  });

  return router;
}
