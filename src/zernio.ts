import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Zernio, ZernioApiError } from '@zernio/node';
import type { DbBreakfastRow } from './breakfasts-repository.js';
import type { R2Storage } from './r2.js';

export type ZernioMediaType = 'image' | 'video';

export type ZernioMediaItem = {
  type: ZernioMediaType;
  url: string;
  thumbnail?: string;
};

export type FacebookAccountSummary = {
  accountId: string;
  username?: string;
  displayName?: string;
  profileUrl?: string;
  isActive: boolean;
  status?: 'healthy' | 'warning' | 'error';
  canPost?: boolean;
  canFetchAnalytics?: boolean;
  needsReconnect?: boolean;
  issues?: string[];
};

export type FacebookPageSummary = {
  id: string;
  name: string;
  username?: string;
  category?: string;
  fanCount?: number;
};

export type FacebookDiscoveryResult = {
  configured: boolean;
  connected: boolean;
  hasAnalyticsAccess: boolean;
  accounts: FacebookAccountSummary[];
  selectedAccount?: FacebookAccountSummary;
  pages: FacebookPageSummary[];
  selectedPageId: string | null;
  selectedPageName: string | null;
};

export type ZernioPostOutcome = {
  zernioPostId: string;
  status: 'published' | 'scheduled';
  platformPostId: string | null;
  platformPostUrl: string | null;
  publishedAt: string | null;
  scheduledFor: string | null;
};

export type FacebookAnalyticsMetric = {
  key: string;
  total: number;
  values: Array<{ date: string; value: number }>;
};

export type FacebookAnalyticsPostItem = {
  id: string;
  content: string;
  publishedAt: string | null;
  platformPostUrl: string | null;
  mediaType: string;
  impressions: number;
  reach: number;
  likes: number;
  comments: number;
  shares: number;
  clicks: number;
  views: number;
  engagementRate: number;
};

export type FacebookDemographicsEntry = {
  dimension: string;
  value: number;
};

export type FacebookAnalyticsReport = {
  configured: boolean;
  connected: boolean;
  analyticsAvailable: boolean;
  unavailableReason?: 'not_configured' | 'no_account' | 'addon_required' | 'permission_missing' | 'upstream_error';
  message?: string;
  account?: FacebookAccountSummary;
  page?: FacebookPageSummary | null;
  dateRange: { from: string; to: string };
  kpis: {
    pageViews: number;
    mediaViews: number;
    uniqueReach: number;
    postEngagements: number;
    videoViews: number;
    followers: number;
    followersGained: number;
    followersLost: number;
    followerGrowth: number;
    followerGrowthPercentage: number;
  };
  metrics: Record<string, FacebookAnalyticsMetric>;
  followerTimeline: Array<{ date: string; followers: number }>;
  posts: FacebookAnalyticsPostItem[];
  demographics: {
    countries: FacebookDemographicsEntry[];
    cities: FacebookDemographicsEntry[];
  };
  unavailableMetrics: Array<{ metric: string; reason: string; message?: string }>;
};

type RawSdkResponse<T> = {
  data?: T;
  error?: unknown;
  response?: Response;
};

export interface ZernioSdkLike {
  accounts: {
    listAccounts(options?: {
      query?: { platform?: string; status?: 'connected' | 'disconnected' | 'all' };
    }): Promise<RawSdkResponse<{
      accounts?: Array<{
        _id?: string;
        platform?: string;
        username?: string;
        displayName?: string;
        profileUrl?: string;
        isActive?: boolean;
      }>;
      hasAnalyticsAccess?: boolean;
    }>>;
    getAllAccountsHealth(options?: {
      query?: { platform?: string };
    }): Promise<RawSdkResponse<{
      accounts?: Array<{
        accountId?: string;
        platform?: string;
        status?: 'healthy' | 'warning' | 'error';
        canPost?: boolean;
        canFetchAnalytics?: boolean;
        needsReconnect?: boolean;
        issues?: string[];
      }>;
    }>>;
    getFollowerStats(options?: {
      query?: { accountIds?: string; fromDate?: string; toDate?: string; granularity?: 'daily' | 'weekly' | 'monthly' };
    }): Promise<RawSdkResponse<{
      accounts?: Array<{
        _id?: string;
        currentFollowers?: number;
        growth?: number;
        growthPercentage?: number;
      }>;
      stats?: Record<string, Array<{ date?: string; followers?: number }>>;
    }>>;
  };
  connect: {
    getFacebookPages(options: {
      path: { accountId: string };
      query?: { refresh?: boolean };
    }): Promise<RawSdkResponse<{
      pages?: Array<{
        id?: string;
        name?: string;
        username?: string;
        category?: string;
        fan_count?: number;
      }>;
      selectedPageId?: string | null;
    }>>;
    updateFacebookPage(options: {
      path: { accountId: string };
      body: { selectedPageId: string };
    }): Promise<RawSdkResponse<{
      message?: string;
      selectedPage?: { id?: string; name?: string };
    }>>;
  };
  media: {
    getMediaPresignedUrl(options: {
      body: { filename: string; contentType: string; size?: number };
    }): Promise<RawSdkResponse<{
      uploadUrl?: string;
      publicUrl?: string;
      key?: string;
      expiresIn?: number;
    }>>;
  };
  posts: {
    createPost(options: {
      body: {
        title?: string;
        content?: string;
        mediaItems?: Array<{ type?: 'image' | 'video' | 'gif' | 'document'; url: string; thumbnail?: string }>;
        platforms?: Array<{
          platform: string;
          accountId: string;
          platformSpecificData?: { pageId?: string; contentType?: 'story' | 'reel'; title?: string };
        }>;
        scheduledFor?: string;
        publishNow?: boolean;
        timezone?: string;
        externalId?: string | null;
      };
      headers?: { 'Idempotency-Key'?: string };
    }): Promise<RawSdkResponse<{
      message?: string;
      post?: {
        _id?: string;
        status?: string;
        publishedAt?: string;
        scheduledFor?: string;
        platforms?: Array<{
          platform?: string;
          accountId?: string;
          status?: string;
          platformPostId?: string;
          platformPostUrl?: string;
          error?: string;
        }>;
      };
    }>>;
    deletePost?(options: {
      path: { postId: string };
    }): Promise<RawSdkResponse<{ message?: string }>>;
    getPost?(options: {
      path: { postId: string };
    }): Promise<RawSdkResponse<{
      post?: {
        _id?: string;
        status?: string;
        publishedAt?: string;
        scheduledFor?: string;
        platforms?: Array<{
          platform?: string;
          status?: string;
          platformPostId?: string;
          platformPostUrl?: string;
          error?: string;
        }>;
      };
    }>>;
  };
  analytics: {
    getFacebookPageInsights(options: {
      query: {
        accountId: string;
        fromDate?: string;
        toDate?: string;
        metrics?: string;
        metricType?: 'total_value' | 'time_series';
      };
    }): Promise<RawSdkResponse<{
      metrics?: Record<string, {
        total?: number;
        values?: Array<{ date?: string; value?: number }>;
      }>;
      unavailableMetrics?: Array<{ metric?: string; reason?: string; message?: string }>;
      dateRange?: { since?: string; until?: string };
    }>>;
    getAnalytics(options?: {
      query?: {
        accountId?: string;
        platform?: string;
        fromDate?: string;
        toDate?: string;
        limit?: number;
        sortBy?: 'date' | 'engagement' | 'impressions' | 'reach' | 'likes' | 'comments' | 'shares' | 'clicks' | 'views';
        order?: 'asc' | 'desc';
        view?: 'full' | 'summary';
      };
    }): Promise<RawSdkResponse<{
      overview?: Record<string, unknown>;
      posts?: Array<{
        _id?: string;
        latePostId?: string | null;
        content?: string | null;
        publishedAt?: string;
        platformPostUrl?: string;
        mediaType?: string;
        analytics?: {
          impressions?: number;
          reach?: number;
          likes?: number;
          comments?: number;
          shares?: number;
          clicks?: number;
          views?: number;
          engagementRate?: number;
        };
      }>;
    }>>;
    getFacebookDemographics(options: {
      query: { accountId: string; breakdown?: string };
    }): Promise<RawSdkResponse<{
      demographics?: {
        country?: Array<{ dimension?: string; value?: number }>;
        city?: Array<{ dimension?: string; value?: number }>;
      };
    }>>;
  };
}

export class ZernioIntegrationError extends Error {
  readonly statusCode: number;
  readonly code?: string;

  constructor(message: string, statusCode = 502, code?: string) {
    super(message);
    this.name = 'ZernioIntegrationError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function createZernioClient(apiKey: string): ZernioSdkLike {
  return new Zernio({
    apiKey,
    baseURL: 'https://zernio.com/api',
    timeout: 60_000,
  }) as unknown as ZernioSdkLike;
}

function localizedZernioMessage(status: number, rawMessage?: string, code?: string): string {
  if (status === 401) {
    return 'Clé d’accès du service Facebook invalide ou expirée. Vérifiez la configuration serveur.';
  }
  if (status === 402 || code === 'ANALYTICS_ADDON_REQUIRED') {
    return 'Le module Analytics est requis sur votre service de diffusion pour lire les statistiques Facebook.';
  }
  if (status === 403) {
    return rawMessage || 'Accès refusé ou autorisations Facebook insuffisantes.';
  }
  if (status === 429) {
    return 'Limite de requêtes atteinte sur le service Facebook. Réessayez dans quelques instants.';
  }
  return rawMessage || `Le service de diffusion Facebook a renvoyé une erreur (${status}).`;
}

function normalizeError(err: unknown): ZernioIntegrationError {
  if (err instanceof ZernioIntegrationError) return err;
  if (err instanceof ZernioApiError) {
    return new ZernioIntegrationError(
      localizedZernioMessage(err.statusCode, err.message, err.code),
      err.statusCode,
      err.code,
    );
  }
  const msg = err instanceof Error ? err.message : 'Erreur de communication avec le service Facebook.';
  return new ZernioIntegrationError(msg, 502);
}

async function unwrapZernio<T>(promise: Promise<RawSdkResponse<T>>): Promise<T> {
  let result: RawSdkResponse<T>;
  try {
    result = await promise;
  } catch (error) {
    throw normalizeError(error);
  }

  const errObj = result.error as { error?: string; message?: string; code?: string; statusCode?: number } | undefined;
  const status = result.response?.status ?? errObj?.statusCode;
  if (result.error || (status !== undefined && status >= 400)) {
    const httpStatus = status && status >= 400 ? status : 502;
    const rawMsg = errObj?.error || errObj?.message;
    throw new ZernioIntegrationError(
      localizedZernioMessage(httpStatus, rawMsg, errObj?.code),
      httpStatus,
      errObj?.code,
    );
  }
  return (result.data ?? {}) as T;
}

export async function discoverFacebookAccountsAndPages(
  client: ZernioSdkLike,
  preferredAccountId?: string | null,
  preferredPageId?: string | null,
  refreshPages = false,
): Promise<FacebookDiscoveryResult> {
  const listed = await unwrapZernio(
    client.accounts.listAccounts({ query: { platform: 'facebook', status: 'connected' } }),
  );
  const rawAccounts = (listed.accounts ?? []).filter(a => (a.platform ?? 'facebook') === 'facebook');
  let healthByAccount = new Map<string, {
    status?: 'healthy' | 'warning' | 'error';
    canPost?: boolean;
    canFetchAnalytics?: boolean;
    needsReconnect?: boolean;
    issues?: string[];
  }>();

  if (rawAccounts.length) {
    try {
      const health = await unwrapZernio(client.accounts.getAllAccountsHealth({ query: { platform: 'facebook' } }));
      for (const item of health.accounts ?? []) {
        if (item.accountId) healthByAccount.set(item.accountId, item);
      }
    } catch {
      // L'état de santé reste informatif et ne bloque pas la découverte du compte.
    }
  }

  const accounts: FacebookAccountSummary[] = rawAccounts
    .filter(a => Boolean(a._id))
    .map(a => {
      const accountId = a._id!;
      const h = healthByAccount.get(accountId);
      return {
        accountId,
        username: a.username,
        displayName: a.displayName,
        profileUrl: a.profileUrl,
        isActive: a.isActive !== false,
        status: h?.status,
        canPost: h?.canPost,
        canFetchAnalytics: h?.canFetchAnalytics,
        needsReconnect: h?.needsReconnect,
        issues: h?.issues,
      };
    });

  if (!accounts.length) {
    return {
      configured: true,
      connected: false,
      hasAnalyticsAccess: Boolean(listed.hasAnalyticsAccess),
      accounts: [],
      pages: [],
      selectedPageId: null,
      selectedPageName: null,
    };
  }

  const selectedAccount =
    (preferredAccountId ? accounts.find(a => a.accountId === preferredAccountId) : undefined) ??
    accounts.find(a => a.isActive) ??
    accounts[0];

  const pageData = await unwrapZernio(
    client.connect.getFacebookPages({
      path: { accountId: selectedAccount.accountId },
      ...(refreshPages ? { query: { refresh: true } } : {}),
    }),
  );

  const pages: FacebookPageSummary[] = (pageData.pages ?? [])
    .filter(p => Boolean(p.id))
    .map(p => ({
      id: p.id!,
      name: p.name || p.username || p.id!,
      username: p.username,
      category: p.category,
      fanCount: typeof p.fan_count === 'number' ? p.fan_count : undefined,
    }));

  const resolvedPageId =
    (preferredPageId && pages.some(p => p.id === preferredPageId) ? preferredPageId : null) ??
    pageData.selectedPageId ??
    pages[0]?.id ??
    null;

  const selectedPage = resolvedPageId ? pages.find(p => p.id === resolvedPageId) : undefined;

  return {
    configured: true,
    connected: true,
    hasAnalyticsAccess: Boolean(listed.hasAnalyticsAccess),
    accounts,
    selectedAccount,
    pages,
    selectedPageId: resolvedPageId,
    selectedPageName: selectedPage?.name ?? selectedAccount.displayName ?? selectedAccount.username ?? null,
  };
}

export async function selectZernioFacebookPage(
  client: ZernioSdkLike,
  accountId: string,
  pageId: string,
): Promise<{ id: string; name: string }> {
  const res = await unwrapZernio(
    client.connect.updateFacebookPage({
      path: { accountId },
      body: { selectedPageId: pageId },
    }),
  );
  return {
    id: res.selectedPage?.id ?? pageId,
    name: res.selectedPage?.name ?? pageId,
  };
}

export async function createFacebookPost(
  client: ZernioSdkLike,
  params: {
    accountId: string;
    pageId?: string | null;
    content: string;
    mediaItems?: ZernioMediaItem[];
    scheduledFor?: string;
    timezone?: string;
    idempotencyKey?: string;
    externalId?: string;
    title?: string;
  },
): Promise<ZernioPostOutcome> {
  const data = await unwrapZernio(
    client.posts.createPost({
      body: {
        ...(params.title ? { title: params.title } : {}),
        content: params.content,
        ...(params.mediaItems?.length ? { mediaItems: params.mediaItems } : {}),
        platforms: [
          {
            platform: 'facebook',
            accountId: params.accountId,
            ...(params.pageId ? { platformSpecificData: { pageId: params.pageId } } : {}),
          },
        ],
        ...(params.scheduledFor
          ? { scheduledFor: params.scheduledFor, timezone: params.timezone ?? 'Africa/Douala' }
          : { publishNow: true }),
        ...(params.externalId ? { externalId: params.externalId } : {}),
      },
      headers: params.idempotencyKey ? { 'Idempotency-Key': params.idempotencyKey } : undefined,
    }),
  );

  const post = data.post;
  const fbEntry = post?.platforms?.find(p => p.platform === 'facebook' && p.accountId === params.accountId)
    ?? post?.platforms?.find(p => p.platform === 'facebook');

  if (fbEntry?.status === 'failed' || (!fbEntry && post?.status === 'failed')) {
    throw new ZernioIntegrationError(
      fbEntry?.error || 'La publication sur la page Facebook a échoué.',
      502,
      'FACEBOOK_PUBLISH_FAILED',
    );
  }

  const zernioPostId = post?._id;
  if (!zernioPostId) {
    throw new ZernioIntegrationError('Réponse incomplète du service Facebook : identifiant de publication manquant.', 502);
  }

  return {
    zernioPostId,
    status: post?.status === 'scheduled' ? 'scheduled' : 'published',
    platformPostId: fbEntry?.platformPostId ?? null,
    platformPostUrl: fbEntry?.platformPostUrl ?? null,
    publishedAt: post?.publishedAt ?? null,
    scheduledFor: post?.scheduledFor ?? null,
  };
}

function inferContentType(key: string, kind: 'video' | 'image'): string {
  const lower = key.toLowerCase();
  if (kind === 'video') {
    if (lower.endsWith('.mov')) return 'video/quicktime';
    if (lower.endsWith('.webm')) return 'video/webm';
    return 'video/mp4';
  }
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

export async function resolveBreakfastMediaDirectUrl(
  client: ZernioSdkLike,
  options: {
    r2?: R2Storage | null;
    dataDir: string;
    breakfastId: string;
    kind: 'video' | 'image';
    mediaType: 'video' | 'cover' | 'thumbnail';
    key: string | null | undefined;
  },
): Promise<string | null> {
  if (!options.key) return null;
  const contentType = inferContentType(options.key, options.kind);

  if (options.r2) {
    const exists = await options.r2.exists(options.key);
    if (!exists) return null;
    // Zernio interdit les redirections 302 : on fournit l'URL directe R2 (publique ou pré-signée).
    return options.r2.getSignedMediaUrl(options.key, {
      expiresIn: 3600,
      contentType,
      private: false,
    });
  }

  // Repli stockage local : téléverser directement le fichier vers Zernio Media Presign.
  const filename = options.mediaType === 'video'
    ? 'video.mp4'
    : options.mediaType === 'cover'
      ? 'cover.jpg'
      : 'thumbnail.jpg';
  const localPath = join(options.dataDir, 'breakfasts', options.breakfastId, filename);
  let bytes: Buffer;
  let size: number;
  try {
    const info = await stat(localPath);
    size = info.size;
    bytes = await readFile(localPath);
  } catch {
    return null;
  }

  const presign = await unwrapZernio(
    client.media.getMediaPresignedUrl({
      body: { filename: `${options.breakfastId}-${filename}`, contentType, size },
    }),
  );
  if (!presign.uploadUrl || !presign.publicUrl) {
    throw new ZernioIntegrationError('Impossible d’obtenir une URL de transfert pour le média Facebook.', 502);
  }
  const putRes = await fetch(presign.uploadUrl, {
    method: 'PUT',
    headers: { 'Content-Type': contentType },
    body: new Uint8Array(bytes),
    signal: AbortSignal.timeout(120_000),
  });
  if (!putRes.ok) {
    throw new ZernioIntegrationError(`Échec du transfert du média vers le service Facebook (${putRes.status}).`, 502);
  }
  return presign.publicUrl;
}

function truncateText(text: string, maxLength: number): string {
  const normalized = text.trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

export function buildBreakfastFacebookReadingContent(row: Pick<DbBreakfastRow, 'title' | 'scripture_ref' | 'scripture_text' | 'summary' | 'body' | 'prayer'>): string {
  const header = row.scripture_ref?.trim()
    ? `🥐 ${row.title.trim()} — ${row.scripture_ref.trim()}`
    : `🥐 ${row.title.trim()}`;
  const blocks: string[] = [header];

  if (row.scripture_text?.trim()) {
    blocks.push(`« ${truncateText(row.scripture_text, 600)} »`);
  }

  const mainText = row.body?.trim() || row.summary?.trim();
  if (mainText) {
    blocks.push(truncateText(mainText, 5500));
  }

  if (row.prayer?.trim()) {
    blocks.push(`🙏 ${truncateText(row.prayer, 1000)}`);
  }

  blocks.push('Koinonia · Méditation matinale quotidienne');
  return truncateText(blocks.join('\n\n'), 60_000);
}

export function buildBreakfastFacebookVideoContent(row: Pick<DbBreakfastRow, 'title' | 'scripture_ref' | 'scripture_text' | 'summary' | 'body'>): string {
  const header = row.scripture_ref?.trim()
    ? `🎥 ${row.title.trim()} — ${row.scripture_ref.trim()}`
    : `🎥 ${row.title.trim()}`;
  const blocks: string[] = [header];

  const teaser = row.summary?.trim() || row.scripture_text?.trim() || row.body?.trim();
  if (teaser) {
    blocks.push(truncateText(teaser, 1500));
  }

  blocks.push('Koinonia · Méditation matinale quotidienne');
  return truncateText(blocks.join('\n\n'), 60_000);
}

function isoDateDaysAgo(days: number): string {
  const d = new Date(Date.now() - days * 86_400_000);
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Africa/Douala' }).format(d);
}

export async function fetchFacebookPageAnalytics(
  client: ZernioSdkLike,
  discovery: FacebookDiscoveryResult,
  options: { fromDate?: string; toDate?: string } = {},
): Promise<FacebookAnalyticsReport> {
  const from = options.fromDate || isoDateDaysAgo(29);
  const to = options.toDate || isoDateDaysAgo(0);

  if (!discovery.connected || !discovery.selectedAccount) {
    return {
      configured: discovery.configured,
      connected: false,
      analyticsAvailable: false,
      unavailableReason: 'no_account',
      message: 'Aucune page Facebook connectée sur le service de diffusion.',
      dateRange: { from, to },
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
  }

  const account = discovery.selectedAccount;
  const page = discovery.pages.find(p => p.id === discovery.selectedPageId) ?? null;

  try {
    const [insightsData, postsData, followerData] = await Promise.all([
      unwrapZernio(
        client.analytics.getFacebookPageInsights({
          query: {
            accountId: account.accountId,
            fromDate: from,
            toDate: to,
            metrics: 'page_media_view,page_total_media_view_unique,page_views_total,page_post_engagements,page_video_views,page_follows,followers_gained,followers_lost',
            metricType: 'time_series',
          },
        }),
      ),
      unwrapZernio(
        client.analytics.getAnalytics({
          query: {
            platform: 'facebook',
            accountId: account.accountId,
            fromDate: from,
            toDate: to,
            limit: 25,
            sortBy: 'date',
            order: 'desc',
            view: 'summary',
          },
        }),
      ),
      unwrapZernio(
        client.accounts.getFollowerStats({
          query: {
            accountIds: account.accountId,
            fromDate: from,
            toDate: to,
            granularity: 'daily',
          },
        }),
      ),
    ]);

    let countries: FacebookDemographicsEntry[] = [];
    let cities: FacebookDemographicsEntry[] = [];
    try {
      const demo = await unwrapZernio(
        client.analytics.getFacebookDemographics({
          query: { accountId: account.accountId, breakdown: 'country,city' },
        }),
      );
      countries = (demo.demographics?.country ?? [])
        .filter(c => Boolean(c.dimension))
        .map(c => ({ dimension: c.dimension!, value: Number(c.value ?? 0) }));
      cities = (demo.demographics?.city ?? [])
        .filter(c => Boolean(c.dimension))
        .map(c => ({ dimension: c.dimension!, value: Number(c.value ?? 0) }));
    } catch {
      // Meta ne renvoie les données démographiques qu'à partir de 100 abonnés.
    }

    const metrics: Record<string, FacebookAnalyticsMetric> = {};
    for (const [key, item] of Object.entries(insightsData.metrics ?? {})) {
      metrics[key] = {
        key,
        total: Number(item?.total ?? 0),
        values: (item?.values ?? [])
          .filter(v => Boolean(v.date))
          .map(v => ({ date: v.date!, value: Number(v.value ?? 0) })),
      };
    }

    const followerAccount = followerData.accounts?.find(a => a._id === account.accountId) ?? followerData.accounts?.[0];
    const followerSeries = followerData.stats?.[account.accountId] ?? Object.values(followerData.stats ?? {})[0] ?? [];

    const followerTimeline = followerSeries
      .filter(p => Boolean(p.date))
      .map(p => ({ date: p.date!, followers: Number(p.followers ?? 0) }));

    const posts: FacebookAnalyticsPostItem[] = (postsData.posts ?? []).map((p, index) => ({
      id: p._id || p.latePostId || `fb-post-${index}`,
      content: p.content ?? '',
      publishedAt: p.publishedAt ?? null,
      platformPostUrl: p.platformPostUrl ?? null,
      mediaType: p.mediaType ?? 'text',
      impressions: Number(p.analytics?.impressions ?? 0),
      reach: Number(p.analytics?.reach ?? 0),
      likes: Number(p.analytics?.likes ?? 0),
      comments: Number(p.analytics?.comments ?? 0),
      shares: Number(p.analytics?.shares ?? 0),
      clicks: Number(p.analytics?.clicks ?? 0),
      views: Number(p.analytics?.views ?? 0),
      engagementRate: Number(p.analytics?.engagementRate ?? 0),
    }));

    const followersTotal = Number(
      followerAccount?.currentFollowers ??
      page?.fanCount ??
      metrics.page_follows?.total ??
      0,
    );

    return {
      configured: true,
      connected: true,
      analyticsAvailable: true,
      account,
      page,
      dateRange: {
        from: insightsData.dateRange?.since || from,
        to: insightsData.dateRange?.until || to,
      },
      kpis: {
        pageViews: metrics.page_views_total?.total ?? 0,
        mediaViews: metrics.page_media_view?.total ?? 0,
        uniqueReach: metrics.page_total_media_view_unique?.total ?? 0,
        postEngagements: metrics.page_post_engagements?.total ?? 0,
        videoViews: metrics.page_video_views?.total ?? 0,
        followers: followersTotal,
        followersGained: metrics.followers_gained?.total ?? 0,
        followersLost: metrics.followers_lost?.total ?? 0,
        followerGrowth: Number(followerAccount?.growth ?? 0),
        followerGrowthPercentage: Number(followerAccount?.growthPercentage ?? 0),
      },
      metrics,
      followerTimeline,
      posts,
      demographics: { countries, cities },
      unavailableMetrics: (insightsData.unavailableMetrics ?? []).map(u => ({
        metric: u.metric || 'inconnu',
        reason: u.reason || 'no_data',
        message: u.message,
      })),
    };
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.statusCode === 402 || normalized.code === 'ANALYTICS_ADDON_REQUIRED') {
      return {
        configured: true,
        connected: true,
        analyticsAvailable: false,
        unavailableReason: 'addon_required',
        message: normalized.message,
        account,
        page,
        dateRange: { from, to },
        kpis: {
          pageViews: 0,
          mediaViews: 0,
          uniqueReach: 0,
          postEngagements: 0,
          videoViews: 0,
          followers: page?.fanCount ?? 0,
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
    }
    if (normalized.statusCode === 403) {
      return {
        configured: true,
        connected: true,
        analyticsAvailable: false,
        unavailableReason: 'permission_missing',
        message: normalized.message,
        account,
        page,
        dateRange: { from, to },
        kpis: {
          pageViews: 0,
          mediaViews: 0,
          uniqueReach: 0,
          postEngagements: 0,
          videoViews: 0,
          followers: page?.fanCount ?? 0,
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
    }
    throw normalized;
  }
}

export type ZernioPostSnapshot = {
  status: 'published' | 'scheduled' | 'failed' | 'pending';
  publishedAt: string | null;
  platformPostId: string | null;
  platformPostUrl: string | null;
  errorMessage: string | null;
};

export async function getZernioPostSnapshot(
  client: ZernioSdkLike,
  postId: string,
): Promise<ZernioPostSnapshot | null> {
  if (!client.posts.getPost) {
    return null;
  }
  try {
    const data = await unwrapZernio(client.posts.getPost({ path: { postId } }));
    const post = data.post;
    if (!post) return null;
    const fb = post.platforms?.find(p => p.platform === 'facebook') ?? post.platforms?.[0];
    const rawStatus = fb?.status || post.status;
    const status: ZernioPostSnapshot['status'] =
      rawStatus === 'published'
        ? 'published'
        : rawStatus === 'scheduled'
          ? 'scheduled'
          : rawStatus === 'failed'
            ? 'failed'
            : 'pending';
    return {
      status,
      publishedAt: post.publishedAt ?? null,
      platformPostId: fb?.platformPostId ?? null,
      platformPostUrl: fb?.platformPostUrl ?? null,
      errorMessage: fb?.error ?? null,
    };
  } catch {
    return null;
  }
}

export async function deleteZernioPost(client: ZernioSdkLike, postId: string): Promise<void> {
  if (!client.posts.deletePost) {
    return;
  }
  try {
    await unwrapZernio(client.posts.deletePost({ path: { postId } }));
  } catch (error) {
    if (error instanceof ZernioIntegrationError) {
      if (error.statusCode === 404) {
        return;
      }
      if (/published posts cannot be deleted|\/unpublish/i.test(error.message)) {
        throw new ZernioIntegrationError(
          'Cette diffusion a déjà été publiée sur Facebook et ne peut pas être désactivée.',
          409,
          'ALREADY_PUBLISHED',
        );
      }
    }
    throw error;
  }
}
