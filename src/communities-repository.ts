import { randomBytes, randomUUID } from 'node:crypto';
import type { Database } from './db.js';
import { adminPermissions, type Admin } from './admin.js';
import { classifyMedia, libraryItem, serveR2Audio, serveR2Image } from './media-library.js';
import type { R2Storage } from './r2.js';
import { wakeCommunityNotifications } from './community-notifications.js';

export const COMMUNITY_CATEGORIES = [
  'Prière',
  'Villes',
  'Jeunesse',
  'Méditation',
  'Famille',
  'Étude biblique',
  'Partage',
  'Vie chrétienne',
] as const;

export const COMMUNITY_COLORS = ['mint', 'sand', 'blue', 'amber', 'rose', 'violet', 'teal', 'slate'] as const;
export type CommunityCategory = typeof COMMUNITY_CATEGORIES[number];
export type CommunityColorPreset = typeof COMMUNITY_COLORS[number];
export type CommunityColor = CommunityColorPreset | `#${string}`;
export type CommunityStatus = 'active' | 'suspended';
export type MembershipStatus = 'pending' | 'member' | 'rejected' | 'suspended';
export type MemberCommunityRole = 'member' | 'moderator';
export type PlatformMemberStatus = 'active' | 'suspended';

export function isValidCommunityColor(value: string): boolean {
  return (COMMUNITY_COLORS as readonly string[]).includes(value) || /^#[0-9a-fA-F]{6}$/.test(value);
}

export class CommunityDomainError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

export type DbCommunityRow = {
  id: string;
  name: string;
  description: string;
  category: string;
  color: string;
  photo_key: string | null;
  read_only: boolean;
  status: CommunityStatus;
  created_by: string | null;
  updated_by: string | null;
  created_at: string | Date;
  updated_at: string | Date;
};

export type CommunityAssignedAdmin = {
  id: string;
  name: string;
  email: string;
};

export type AdminCommunityRecord = {
  id: string;
  name: string;
  description: string;
  category: string;
  color: string;
  photoUrl?: string;
  hasPhoto: boolean;
  readOnly: boolean;
  status: CommunityStatus;
  membersCount: number;
  pendingCount: number;
  suspendedMembersCount: number;
  messagesCount: number;
  assignedAdmins: CommunityAssignedAdmin[];
  createdAt: string;
  updatedAt: string;
};

export type CommunityMemberRecord = {
  communityId: string;
  communityName: string;
  userId: string;
  displayName: string;
  email: string;
  country: string;
  city: string;
  church: string;
  status: MembershipStatus;
  role: MemberCommunityRole;
  decisionReason: string;
  notificationsEnabled: boolean;
  platformStatus: PlatformMemberStatus;
  joinedAt: string;
  decidedAt?: string;
};

export type PlatformMemberRecord = {
  userId: string;
  displayName: string;
  email: string;
  phone: string;
  country: string;
  city: string;
  church: string;
  noChurch: boolean;
  status: PlatformMemberStatus;
  joinedAt: string;
  communities: {
    communityId: string;
    communityName: string;
    status: MembershipStatus;
    role: MemberCommunityRole;
  }[];
};

export type CommunityMessageRecord = {
  id: string;
  communityId: string;
  senderName: string;
  senderRole: 'admin' | 'moderator' | 'member';
  avatarInitials: string;
  body: string;
  audioUrl?: string;
  audioDurationMs?: number;
  pinnedAt?: string | null;
  createdAt: string;
  timeLabel: string;
  isMe?: boolean;
};

export type ModeratorMemberRecord = {
  userId: string;
  displayName: string;
  status: MembershipStatus;
  role: MemberCommunityRole;
  createdAt: string;
};

export type MobileCommunityRecord = {
  id: string;
  name: string;
  description: string;
  category: string;
  color: string;
  photoUrl?: string;
  readOnly: boolean;
  membersCount: number;
  adminName: string;
  myStatus: 'member' | 'pending' | 'rejected' | 'none';
  myRole: MemberCommunityRole | null;
  decisionReason?: string;
  notificationsEnabled: boolean;
  unreadCount: number;
};

function toIsoString(value: string | Date | null | undefined): string {
  if (!value) return new Date().toISOString();
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function formatTimeLabel(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Africa/Douala' }).format(new Date());
  const msgDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Africa/Douala' }).format(date);
  const time = new Intl.DateTimeFormat('fr-FR', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Africa/Douala',
  }).format(date);
  if (msgDay === today) return time;
  const dayLabel = new Intl.DateTimeFormat('fr-FR', {
    day: 'numeric',
    month: 'short',
    timeZone: 'Africa/Douala',
  }).format(date);
  return `${dayLabel}, ${time}`;
}

export function computeInitials(name: string): string {
  const cleaned = name.trim();
  if (!cleaned) return 'K';
  const parts = cleaned.split(/\s+/).slice(0, 2);
  return parts.map(part => part[0]).join('').toUpperCase() || 'K';
}

export function slugifyCommunityName(name: string): string {
  const base = name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base || 'communaute';
}

export function canManageAllCommunities(admin: Admin): boolean {
  return adminPermissions(admin.role).includes('communities:manage');
}

export async function canAdministerCommunity(pool: Database, admin: Admin, communityId: string): Promise<boolean> {
  if (canManageAllCommunities(admin)) return true;
  if (!adminPermissions(admin.role).includes('communities:write')) return false;
  const res = await pool.query(
    'SELECT 1 FROM koinonia_community_admins WHERE community_id = $1 AND admin_user_id = $2',
    [communityId, admin.user_id],
    { retryRead: true },
  );
  return (res.rowCount ?? res.rows.length) > 0;
}

export async function resolveCommunityPhotoKey(
  storage: R2Storage | null,
  photoRef: string | null | undefined,
): Promise<string | null | undefined> {
  if (photoRef === undefined) return undefined;
  if (photoRef === null || photoRef.trim() === '') return null;
  if (!storage) {
    throw new CommunityDomainError('Configurez le stockage média avant d’associer une photo.', 400);
  }
  const key = photoRef.trim();
  if (libraryItem({ key, size: 0 })?.kind !== 'image' || !(await storage.headObject(key))) {
    throw new CommunityDomainError('La photo sélectionnée est introuvable ou son format est incompatible.', 400);
  }
  return key;
}

export async function serveCommunityPhoto(
  request: Request,
  storage: R2Storage | null,
  photoKey: string | null,
  options: { private?: boolean } = {},
): Promise<Response | undefined> {
  return serveR2Image(request, storage, photoKey, options);
}

export async function findCommunityById(pool: Database, id: string): Promise<DbCommunityRow | undefined> {
  const res = await pool.query(
    `SELECT id, name, description, category, color, photo_key, read_only, status, created_by, updated_by, created_at, updated_at
     FROM koinonia_communities WHERE id = $1`,
    [id.trim().toLowerCase()],
    { retryRead: true },
  );
  return res.rows[0] as DbCommunityRow | undefined;
}

export async function allocateCommunityId(pool: Database, name: string, requestedId?: string): Promise<string> {
  if (requestedId) {
    const clean = requestedId.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    if (clean.length >= 2 && !(await findCommunityById(pool, clean))) return clean;
  }
  const base = slugifyCommunityName(name);
  if (!(await findCommunityById(pool, base))) return base;
  return `${base}-${randomBytes(3).toString('hex')}`;
}

export async function listAssignableCommunityAdmins(pool: Database): Promise<CommunityAssignedAdmin[]> {
  const res = await pool.query(
    `SELECT id, name, email
     FROM koinonia_admin_auth_users
     WHERE NOT COALESCE(banned, false)
       AND role IN ('owner', 'administrator', 'community_admin', 'community_animator')
     ORDER BY name ASC`,
    [],
    { retryRead: true },
  );
  return res.rows.map(row => ({
    id: String(row.id),
    name: String(row.name),
    email: String(row.email),
  }));
}

async function hydrateAdminCommunities(pool: Database, rows: DbCommunityRow[]): Promise<AdminCommunityRecord[]> {
  if (!rows.length) return [];
  const ids = rows.map(row => row.id);
  const [countsRes, adminsRes] = await Promise.all([
    pool.query(
      `SELECT c.id AS community_id,
              COALESCE(m.members_count, 0)::int AS members_count,
              COALESCE(m.pending_count, 0)::int AS pending_count,
              COALESCE(m.suspended_count, 0)::int AS suspended_count,
              COALESCE(msg.messages_count, 0)::int AS messages_count
       FROM unnest($1::text[]) AS c(id)
       LEFT JOIN (
         SELECT community_id,
                COUNT(*) FILTER (WHERE status = 'member') AS members_count,
                COUNT(*) FILTER (WHERE status = 'pending') AS pending_count,
                COUNT(*) FILTER (WHERE status = 'suspended') AS suspended_count
         FROM koinonia_community_members
         GROUP BY community_id
       ) m ON m.community_id = c.id
       LEFT JOIN (
         SELECT community_id, COUNT(*) AS messages_count
         FROM koinonia_community_messages
         GROUP BY community_id
       ) msg ON msg.community_id = c.id`,
      [ids],
      { retryRead: true },
    ),
    pool.query(
      `SELECT ca.community_id, u.id, u.name, u.email
       FROM koinonia_community_admins ca
       JOIN koinonia_admin_auth_users u ON u.id = ca.admin_user_id
       WHERE ca.community_id = ANY($1::text[])
       ORDER BY u.name ASC`,
      [ids],
      { retryRead: true },
    ),
  ]);

  const countsMap = new Map(
    countsRes.rows.map(row => [String(row.community_id), {
      membersCount: Number(row.members_count ?? 0),
      pendingCount: Number(row.pending_count ?? 0),
      suspendedMembersCount: Number(row.suspended_count ?? 0),
      messagesCount: Number(row.messages_count ?? 0),
    }]),
  );

  const adminsMap = new Map<string, CommunityAssignedAdmin[]>();
  for (const row of adminsRes.rows) {
    const cid = String(row.community_id);
    const list = adminsMap.get(cid) ?? [];
    list.push({ id: String(row.id), name: String(row.name), email: String(row.email) });
    adminsMap.set(cid, list);
  }

  return rows.map(row => {
    const counts = countsMap.get(row.id) ?? {
      membersCount: 0, pendingCount: 0, suspendedMembersCount: 0, messagesCount: 0,
    };
    const updatedAt = toIsoString(row.updated_at);
    const version = encodeURIComponent(String(new Date(updatedAt).getTime()));
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      category: row.category,
      color: row.color,
      ...(row.photo_key ? { photoUrl: `/api/admin/communities/${encodeURIComponent(row.id)}/photo?v=${version}` } : {}),
      hasPhoto: Boolean(row.photo_key),
      readOnly: Boolean(row.read_only),
      status: row.status,
      ...counts,
      assignedAdmins: adminsMap.get(row.id) ?? [],
      createdAt: toIsoString(row.created_at),
      updatedAt,
    };
  });
}

export async function listAdminCommunities(pool: Database, admin: Admin): Promise<AdminCommunityRecord[]> {
  const all = canManageAllCommunities(admin);
  const res = all
    ? await pool.query(
        `SELECT id, name, description, category, color, photo_key, read_only, status, created_by, updated_by, created_at, updated_at
         FROM koinonia_communities
         ORDER BY status = 'active' DESC, created_at DESC`,
        [],
        { retryRead: true },
      )
    : await pool.query(
        `SELECT c.id, c.name, c.description, c.category, c.color, c.photo_key, c.read_only, c.status, c.created_by, c.updated_by, c.created_at, c.updated_at
         FROM koinonia_communities c
         JOIN koinonia_community_admins ca ON ca.community_id = c.id
         WHERE ca.admin_user_id = $1
         ORDER BY c.status = 'active' DESC, c.created_at DESC`,
        [admin.user_id],
        { retryRead: true },
      );
  return hydrateAdminCommunities(pool, res.rows as DbCommunityRow[]);
}

export type CommunityWriteInput = {
  id?: string;
  name: string;
  description: string;
  category: string;
  color: string;
  photoKey?: string | null;
  readOnly: boolean;
  status: CommunityStatus;
  assignedAdminIds?: string[];
};

async function syncAssignedAdmins(pool: Database, communityId: string, adminIds: string[], actorId: string) {
  const uniqueIds = [...new Set(adminIds.map(id => id.trim()).filter(Boolean))];
  const statements: { text: string; parameters?: unknown[] }[] = [
    { text: 'DELETE FROM koinonia_community_admins WHERE community_id = $1', parameters: [communityId] },
  ];
  if (uniqueIds.length) {
    statements.push({
      text: `INSERT INTO koinonia_community_admins (community_id, admin_user_id, assigned_by)
             SELECT $1, u.id, $3
             FROM koinonia_admin_auth_users u
             WHERE u.id = ANY($2::text[]) AND NOT COALESCE(u.banned, false)
               AND u.role IN ('owner', 'administrator', 'community_admin', 'community_animator')
             ON CONFLICT (community_id, admin_user_id) DO NOTHING`,
      parameters: [communityId, uniqueIds, actorId],
    });
  }
  await pool.transaction(statements);
}

export async function createCommunity(
  pool: Database,
  input: CommunityWriteInput,
  actorId: string,
): Promise<AdminCommunityRecord> {
  const id = await allocateCommunityId(pool, input.name, input.id);
  const res = await pool.query(
    `INSERT INTO koinonia_communities (
      id, name, description, category, color, photo_key, read_only, status, created_by, updated_by
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
    RETURNING id, name, description, category, color, photo_key, read_only, status, created_by, updated_by, created_at, updated_at`,
    [id, input.name.trim(), input.description.trim(), input.category.trim(), input.color, input.photoKey ?? null, input.readOnly, input.status, actorId],
  );
  if (input.assignedAdminIds?.length) {
    await syncAssignedAdmins(pool, id, input.assignedAdminIds, actorId);
  }
  const hydrated = await hydrateAdminCommunities(pool, res.rows as DbCommunityRow[]);
  return hydrated[0]!;
}

export async function updateCommunity(
  pool: Database,
  current: DbCommunityRow,
  input: Partial<CommunityWriteInput>,
  actorId: string,
  allowPrivilegedFields: boolean,
): Promise<AdminCommunityRecord> {
  const res = await pool.query(
    `UPDATE koinonia_communities SET
      name = $2,
      description = $3,
      category = $4,
      color = $5,
      photo_key = $6,
      read_only = $7,
      status = $8,
      updated_by = $9,
      updated_at = now()
    WHERE id = $1
    RETURNING id, name, description, category, color, photo_key, read_only, status, created_by, updated_by, created_at, updated_at`,
    [
      current.id,
      input.name !== undefined ? input.name.trim() : current.name,
      input.description !== undefined ? input.description.trim() : current.description,
      input.category !== undefined ? input.category.trim() : current.category,
      input.color ?? current.color,
      input.photoKey === undefined ? current.photo_key : input.photoKey,
      input.readOnly !== undefined ? input.readOnly : current.read_only,
      allowPrivilegedFields && input.status ? input.status : current.status,
      actorId,
    ],
  );
  if (allowPrivilegedFields && input.assignedAdminIds !== undefined) {
    await syncAssignedAdmins(pool, current.id, input.assignedAdminIds, actorId);
  }
  const hydrated = await hydrateAdminCommunities(pool, res.rows as DbCommunityRow[]);
  return hydrated[0]!;
}

export async function deleteCommunity(pool: Database, communityId: string): Promise<boolean> {
  const res = await pool.query('DELETE FROM koinonia_communities WHERE id = $1', [communityId]);
  return (res.rowCount ?? 0) > 0;
}

function mapCommunityMemberRow(row: Record<string, unknown>): CommunityMemberRecord {
  const data = (row.profile_data ?? {}) as Record<string, unknown>;
  const displayName = String(row.display_name ?? '').trim()
    || String(row.email ?? '').split('@')[0]
    || `Membre ${String(row.user_id).slice(0, 6)}`;
  return {
    communityId: String(row.community_id),
    communityName: String(row.community_name ?? ''),
    userId: String(row.user_id),
    displayName,
    email: String(row.email ?? ''),
    country: String(data.country ?? ''),
    city: String(data.city ?? ''),
    church: String(data.church ?? ''),
    status: row.status as MembershipStatus,
    role: row.role === 'moderator' ? 'moderator' : 'member',
    decisionReason: String(row.decision_reason ?? ''),
    notificationsEnabled: Boolean(row.notifications_enabled ?? true),
    platformStatus: row.profile_status === 'suspended' ? 'suspended' : 'active',
    joinedAt: toIsoString(row.created_at as string | Date),
    decidedAt: row.decided_at ? toIsoString(row.decided_at as string | Date) : undefined,
  };
}

export async function listAdminMemberships(
  pool: Database,
  admin: Admin,
  communityId?: string,
): Promise<CommunityMemberRecord[]> {
  const all = canManageAllCommunities(admin);
  const res = await pool.query(
    `SELECT cm.community_id, c.name AS community_name, cm.user_id, cm.status, cm.role,
            cm.decision_reason, cm.notifications_enabled, cm.created_at, cm.decided_at,
            COALESCE(p.display_name, '') AS display_name,
            COALESCE(p.email, '') AS email,
            COALESCE(p.status, 'active') AS profile_status,
            COALESCE(p.data, '{}'::jsonb) AS profile_data
     FROM koinonia_community_members cm
     JOIN koinonia_communities c ON c.id = cm.community_id
     LEFT JOIN koinonia_profiles p ON p.user_id = cm.user_id
     WHERE ($1::boolean OR EXISTS (
       SELECT 1 FROM koinonia_community_admins ca WHERE ca.community_id = c.id AND ca.admin_user_id = $2
     ))
       AND ($3::text IS NULL OR cm.community_id = $3)
     ORDER BY (cm.status = 'pending') DESC, cm.updated_at DESC`,
    [all, admin.user_id, communityId ?? null],
    { retryRead: true },
  );
  return res.rows.map(row => mapCommunityMemberRow(row as Record<string, unknown>));
}

export async function decideMembership(
  pool: Database,
  communityId: string,
  userId: string,
  status: MembershipStatus,
  actorId: string,
  reason = '',
): Promise<CommunityMemberRecord> {
  const res = await pool.query(
    `INSERT INTO koinonia_community_members (
       community_id, user_id, status, role, decision_reason, decided_by, decided_at
     ) VALUES ($1, $2, $3, 'member', $4, $5, now())
     ON CONFLICT (community_id, user_id) DO UPDATE SET
       status = EXCLUDED.status,
       role = CASE WHEN EXCLUDED.status IN ('rejected', 'suspended') THEN 'member' ELSE koinonia_community_members.role END,
       decision_reason = EXCLUDED.decision_reason,
       decided_by = EXCLUDED.decided_by,
       decided_at = now(),
       updated_at = now()
     RETURNING community_id, user_id, status, role, decision_reason, notifications_enabled, created_at, decided_at`,
    [communityId, userId, status, reason.trim(), actorId],
  );
  const memberRes = await pool.query(
    `SELECT cm.community_id, c.name AS community_name, cm.user_id, cm.status, cm.role,
            cm.decision_reason, cm.notifications_enabled, cm.created_at, cm.decided_at,
            COALESCE(p.display_name, '') AS display_name, COALESCE(p.email, '') AS email,
            COALESCE(p.status, 'active') AS profile_status, COALESCE(p.data, '{}'::jsonb) AS profile_data
     FROM koinonia_community_members cm
     JOIN koinonia_communities c ON c.id = cm.community_id
     LEFT JOIN koinonia_profiles p ON p.user_id = cm.user_id
     WHERE cm.community_id = $1 AND cm.user_id = $2`,
    [res.rows[0]!.community_id, res.rows[0]!.user_id],
  );
  return mapCommunityMemberRow(memberRes.rows[0] as Record<string, unknown>);
}

export async function setMemberCommunityRole(
  pool: Database,
  communityId: string,
  userId: string,
  role: MemberCommunityRole,
): Promise<CommunityMemberRecord> {
  const res = await pool.query(
    `UPDATE koinonia_community_members
     SET role = $3, updated_at = now()
     WHERE community_id = $1 AND user_id = $2 AND status = 'member'
     RETURNING community_id, user_id`,
    [communityId, userId, role],
  );
  if (!res.rows.length) {
    throw new CommunityDomainError('Seuls les membres actifs du groupe peuvent changer de rôle.', 400);
  }
  const rows = await listAdminMemberships(
    pool,
    { user_id: 'system', email: '', name: '', role: 'owner', must_change_password: false, active: true },
    communityId,
  );
  const updated = rows.find(item => item.userId === userId);
  if (!updated) throw new CommunityDomainError('Membre introuvable dans cette communauté.', 404);
  return updated;
}

export async function removeMemberFromCommunity(pool: Database, communityId: string, userId: string): Promise<boolean> {
  const res = await pool.query(
    'DELETE FROM koinonia_community_members WHERE community_id = $1 AND user_id = $2',
    [communityId, userId],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function listPlatformMembers(pool: Database): Promise<PlatformMemberRecord[]> {
  const [profilesRes, membershipsRes] = await Promise.all([
    pool.query(
      `SELECT user_id, display_name, email, status, data, created_at
       FROM koinonia_profiles
       ORDER BY created_at DESC`,
      [],
      { retryRead: true },
    ),
    pool.query(
      `SELECT cm.user_id, cm.community_id, c.name AS community_name, cm.status, cm.role
       FROM koinonia_community_members cm
       JOIN koinonia_communities c ON c.id = cm.community_id`,
      [],
      { retryRead: true },
    ),
  ]);

  const byUser = new Map<string, PlatformMemberRecord['communities']>();
  for (const row of membershipsRes.rows) {
    const uid = String(row.user_id);
    const list = byUser.get(uid) ?? [];
    list.push({
      communityId: String(row.community_id),
      communityName: String(row.community_name),
      status: row.status as MembershipStatus,
      role: row.role === 'moderator' ? 'moderator' : 'member',
    });
    byUser.set(uid, list);
  }

  return profilesRes.rows.map(row => {
    const data = (row.data ?? {}) as Record<string, unknown>;
    const userId = String(row.user_id);
    const email = String(row.email ?? '');
    const displayName = String(row.display_name ?? '').trim()
      || email.split('@')[0]
      || `Membre ${userId.slice(0, 6)}`;
    return {
      userId,
      displayName,
      email,
      phone: String(data.phone ?? ''),
      country: String(data.country ?? ''),
      city: String(data.city ?? ''),
      church: String(data.church ?? ''),
      noChurch: Boolean(data.noChurch),
      status: row.status === 'suspended' ? 'suspended' : 'active',
      joinedAt: toIsoString(row.created_at as string | Date),
      communities: byUser.get(userId) ?? [],
    };
  });
}

export async function setPlatformMemberStatus(
  pool: Database,
  userId: string,
  status: PlatformMemberStatus,
): Promise<boolean> {
  const res = await pool.query(
    'UPDATE koinonia_profiles SET status = $2, updated_at = now() WHERE user_id = $1',
    [userId, status],
  );
  return (res.rowCount ?? 0) > 0;
}

function mapCommunityMessageRow(
  row: Record<string, unknown>,
  viewerUserId?: string,
  isAdminView = false,
): CommunityMessageRecord {
  const id = String(row.id);
  const communityId = String(row.community_id);
  const senderName = String(row.sender_name);
  const audioKey = typeof row.audio_key === 'string' && row.audio_key ? row.audio_key : null;
  const audioDurationMs = typeof row.audio_duration_ms === 'number' ? row.audio_duration_ms : undefined;
  const pinnedAt = row.pinned_at ? toIsoString(row.pinned_at as string | Date) : null;

  return {
    id,
    communityId,
    senderName,
    senderRole: (row.sender_role as CommunityMessageRecord['senderRole']) ?? 'member',
    avatarInitials: computeInitials(senderName),
    body: String(row.body ?? ''),
    ...(audioKey
      ? {
          audioUrl: isAdminView
            ? `/api/admin/communities/${encodeURIComponent(communityId)}/messages/${encodeURIComponent(id)}/audio`
            : `/api/communities/${encodeURIComponent(communityId)}/messages/${encodeURIComponent(id)}/audio`,
        }
      : {}),
    ...(audioDurationMs !== undefined ? { audioDurationMs } : {}),
    ...(pinnedAt ? { pinnedAt } : {}),
    createdAt: toIsoString(row.created_at as string | Date),
    timeLabel: formatTimeLabel(row.created_at as string | Date),
    ...(viewerUserId ? { isMe: row.sender_user_id === viewerUserId } : {}),
  };
}

export async function listCommunityMessages(
  pool: Database,
  communityId: string,
  viewerUserId?: string,
  limit = 100,
  isAdminView = false,
): Promise<CommunityMessageRecord[]> {
  const res = await pool.query(
    `SELECT id, community_id, sender_user_id, sender_name, sender_role, body, audio_key, audio_duration_ms, pinned_at, created_at
     FROM koinonia_community_messages
     WHERE community_id = $1
     ORDER BY created_at DESC
     LIMIT $2`,
    [communityId, limit],
    { retryRead: true },
  );
  return res.rows.reverse().map(row => mapCommunityMessageRow(row, viewerUserId, isAdminView));
}

export async function postAdminCommunityMessage(
  pool: Database,
  communityId: string,
  admin: Admin,
  body: string,
): Promise<CommunityMessageRecord> {
  const id = randomUUID();
  const res = await pool.query(
    `INSERT INTO koinonia_community_messages (id, community_id, sender_admin_id, sender_name, sender_role, body)
     VALUES ($1, $2, $3, $4, 'admin', $5)
     RETURNING id, community_id, sender_name, sender_role, body, created_at`,
    [id, communityId, admin.user_id, admin.name || 'Administration Koinonia', body.trim()],
  );
  const row = res.rows[0]!;
  wakeCommunityNotifications();
  return {
    id: String(row.id),
    communityId: String(row.community_id),
    senderName: String(row.sender_name),
    senderRole: 'admin',
    avatarInitials: computeInitials(String(row.sender_name)),
    body: String(row.body),
    createdAt: toIsoString(row.created_at as string | Date),
    timeLabel: formatTimeLabel(row.created_at as string | Date),
  };
}

export async function deleteCommunityMessage(pool: Database, communityId: string, messageId: string): Promise<boolean> {
  const res = await pool.query(
    'DELETE FROM koinonia_community_messages WHERE community_id = $1 AND id = $2',
    [communityId, messageId],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function isPlatformMemberSuspended(pool: Database, userId: string): Promise<boolean> {
  const res = await pool.query(
    'SELECT status FROM koinonia_profiles WHERE user_id = $1',
    [userId],
    { retryRead: true },
  );
  return res.rows[0]?.status === 'suspended';
}

export async function listMobileCommunities(pool: Database, userId?: string): Promise<MobileCommunityRecord[]> {
  if (userId && await isPlatformMemberSuspended(pool, userId)) {
    return [];
  }
  const res = await pool.query(
    `SELECT c.id, c.name, c.description, c.category, c.color, c.photo_key, c.read_only, c.updated_at,
            COALESCE(mc.members_count, 0)::int AS members_count,
            COALESCE(adm.admin_names, '') AS admin_name,
            COALESCE(my.status, 'none') AS my_status,
            my.role AS my_role,
            COALESCE(my.decision_reason, '') AS decision_reason,
            COALESCE(my.notifications_enabled, true) AS notifications_enabled,
            COALESCE(unread.unread_count, 0)::int AS unread_count
     FROM koinonia_communities c
     LEFT JOIN (
       SELECT community_id, COUNT(*) FILTER (WHERE status = 'member') AS members_count
       FROM koinonia_community_members
       GROUP BY community_id
     ) mc ON mc.community_id = c.id
     LEFT JOIN (
       SELECT ca.community_id, string_agg(u.name, ', ' ORDER BY u.name) AS admin_names
       FROM koinonia_community_admins ca
       JOIN koinonia_admin_auth_users u ON u.id = ca.admin_user_id
       GROUP BY ca.community_id
     ) adm ON adm.community_id = c.id
     LEFT JOIN koinonia_community_members my
       ON my.community_id = c.id AND my.user_id = $1
     LEFT JOIN (
       SELECT m.community_id, COUNT(*) AS unread_count
       FROM koinonia_community_messages m
       JOIN koinonia_community_members cm ON cm.community_id = m.community_id AND cm.user_id = $1
       WHERE cm.status = 'member'
         AND m.created_at > cm.last_read_at
         AND (m.sender_user_id IS NULL OR m.sender_user_id <> $1)
       GROUP BY m.community_id
     ) unread ON unread.community_id = c.id
     WHERE c.status = 'active'
       AND (my.status IS NULL OR my.status <> 'suspended')
     ORDER BY (my.status = 'member') DESC, (my.status = 'pending') DESC, c.created_at DESC`,
    [userId ?? null],
    { retryRead: true },
  );

  return res.rows.map(row => {
    const colorValue = String(row.color ?? 'mint');
    const version = row.updated_at ? encodeURIComponent(String(new Date(row.updated_at as string | Date).getTime())) : '1';
    return {
      id: String(row.id),
      name: String(row.name),
      description: String(row.description),
      category: String(row.category),
      color: isValidCommunityColor(colorValue) ? colorValue : 'mint',
      ...(row.photo_key ? { photoUrl: `/api/communities/${encodeURIComponent(String(row.id))}/photo?v=${version}` } : {}),
      readOnly: Boolean(row.read_only),
      membersCount: Number(row.members_count ?? 0),
      adminName: String(row.admin_name || '').trim() || 'Équipe Koinonia',
      myStatus: (row.my_status as MobileCommunityRecord['myStatus']) || 'none',
      myRole: row.my_status === 'member' ? (row.my_role === 'moderator' ? 'moderator' : 'member') : null,
      ...(row.my_status === 'rejected' && row.decision_reason ? { decisionReason: String(row.decision_reason) } : {}),
      notificationsEnabled: Boolean(row.notifications_enabled ?? true),
      unreadCount: row.my_status === 'member' ? Number(row.unread_count ?? 0) : 0,
    };
  });
}

export async function requestJoinCommunity(pool: Database, communityId: string, userId: string): Promise<'pending' | 'member'> {
  if (await isPlatformMemberSuspended(pool, userId)) {
    throw new CommunityDomainError('Votre compte ne peut pas rejoindre de communauté pour le moment.', 403);
  }
  const community = await findCommunityById(pool, communityId);
  if (!community || community.status !== 'active') {
    throw new CommunityDomainError('Communauté introuvable.', 404);
  }
  const existing = await pool.query(
    'SELECT status FROM koinonia_community_members WHERE community_id = $1 AND user_id = $2',
    [community.id, userId],
  );
  const status = existing.rows[0]?.status as MembershipStatus | undefined;
  if (status === 'suspended') {
    throw new CommunityDomainError('Communauté introuvable.', 404);
  }
  if (status === 'member') return 'member';

  await pool.query(
    `INSERT INTO koinonia_community_members (community_id, user_id, status, role, decision_reason)
     VALUES ($1, $2, 'pending', 'member', '')
     ON CONFLICT (community_id, user_id) DO UPDATE SET
       status = 'pending',
       decision_reason = '',
       updated_at = now()`,
    [community.id, userId],
  );
  return 'pending';
}

export async function leaveCommunityOrCancelRequest(pool: Database, communityId: string, userId: string): Promise<boolean> {
  const res = await pool.query(
    `DELETE FROM koinonia_community_members
     WHERE community_id = $1 AND user_id = $2 AND status <> 'suspended'`,
    [communityId.trim().toLowerCase(), userId],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function setMobileCommunityNotifications(
  pool: Database,
  communityId: string,
  userId: string,
  enabled: boolean,
): Promise<boolean> {
  if (await isPlatformMemberSuspended(pool, userId)) {
    throw new CommunityDomainError('Accès refusé.', 403);
  }
  const res = await pool.query(
    `UPDATE koinonia_community_members cm
     SET notifications_enabled = $3, updated_at = now()
     FROM koinonia_communities c
     WHERE cm.community_id = c.id
       AND c.id = $1
       AND c.status = 'active'
       AND cm.user_id = $2
       AND cm.status IN ('member', 'pending')`,
    [communityId.trim().toLowerCase(), userId, enabled],
  );
  if (!res.rowCount) {
    throw new CommunityDomainError('Vous ne faites pas partie de cette communauté.', 403);
  }
  return enabled;
}

async function assertMobileMemberAccess(pool: Database, communityId: string, userId: string) {
  if (await isPlatformMemberSuspended(pool, userId)) {
    throw new CommunityDomainError('Communauté introuvable.', 404);
  }
  const community = await findCommunityById(pool, communityId);
  if (!community || community.status !== 'active') {
    throw new CommunityDomainError('Communauté introuvable.', 404);
  }
  const mem = await pool.query(
    'SELECT status, role FROM koinonia_community_members WHERE community_id = $1 AND user_id = $2',
    [community.id, userId],
    { retryRead: true },
  );
  const membership = mem.rows[0] as { status: MembershipStatus; role: MemberCommunityRole } | undefined;
  if (!membership || membership.status === 'suspended') {
    throw new CommunityDomainError('Communauté introuvable.', 404);
  }
  if (membership.status !== 'member') {
    throw new CommunityDomainError('Votre adhésion doit être validée avant d’accéder aux échanges.', 403);
  }
  return { community, membership };
}

export async function listMobileMessagesForMember(pool: Database, communityId: string, userId: string): Promise<CommunityMessageRecord[]> {
  const { community } = await assertMobileMemberAccess(pool, communityId, userId);
  await pool.query(
    'UPDATE koinonia_community_members SET last_read_at = now() WHERE community_id = $1 AND user_id = $2',
    [community.id, userId],
  );
  return listCommunityMessages(pool, community.id, userId);
}

export async function postMobileMessageFromMember(
  pool: Database,
  communityId: string,
  userId: string,
  body: string,
): Promise<CommunityMessageRecord> {
  const { community, membership } = await assertMobileMemberAccess(pool, communityId, userId);
  if (community.read_only && membership.role !== 'moderator') {
    throw new CommunityDomainError('Seuls les responsables ou animateurs peuvent publier dans cette communauté.', 403);
  }
  const profile = await pool.query(
    'SELECT display_name, email FROM koinonia_profiles WHERE user_id = $1',
    [userId],
    { retryRead: true },
  );
  const row = profile.rows[0];
  const senderName = String(row?.display_name ?? '').trim()
    || String(row?.email ?? '').split('@')[0]
    || 'Membre Koinonia';
  const senderRole = membership.role === 'moderator' ? 'moderator' : 'member';
  const id = randomUUID();
  const inserted = await pool.query(
    `INSERT INTO koinonia_community_messages (id, community_id, sender_user_id, sender_name, sender_role, body)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, community_id, sender_name, sender_role, body, created_at`,
    [id, community.id, userId, senderName, senderRole, body.trim()],
  );
  await pool.query(
    'UPDATE koinonia_community_members SET last_read_at = now() WHERE community_id = $1 AND user_id = $2',
    [community.id, userId],
  );
  const msg = inserted.rows[0]!;
  wakeCommunityNotifications();
  return mapCommunityMessageRow({ ...msg, sender_user_id: userId }, userId);
}

const VOICE_MIME_TO_EXT: Record<string, string> = {
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/ogg': 'ogg',
  'audio/webm': 'webm',
};
const MAX_VOICE_BYTES = 10 * 1024 * 1024;

export async function postMobileVoiceMessageFromMember(
  pool: Database,
  r2: R2Storage | null,
  communityId: string,
  userId: string,
  bytes: Uint8Array,
  rawMimeType: string,
  durationMs?: number,
  caption?: string,
): Promise<CommunityMessageRecord> {
  const { community, membership } = await assertMobileMemberAccess(pool, communityId, userId);
  if (community.read_only && membership.role !== 'moderator') {
    throw new CommunityDomainError('Seuls les responsables ou animateurs peuvent publier dans cette communauté.', 403);
  }
  if (!r2) {
    throw new CommunityDomainError('Le stockage des messages vocaux n’est pas configuré.', 503);
  }
  if (!bytes.byteLength || bytes.byteLength > MAX_VOICE_BYTES) {
    throw new CommunityDomainError('Message vocal invalide ou supérieur à 10 Mo.', 400);
  }
  const normalizedMime = rawMimeType.split(';')[0]?.trim().toLowerCase() || 'audio/mp4';
  const ext = VOICE_MIME_TO_EXT[normalizedMime] ?? 'm4a';
  const storedMime = VOICE_MIME_TO_EXT[normalizedMime] ? normalizedMime : 'audio/mp4';

  const profile = await pool.query(
    'SELECT display_name, email FROM koinonia_profiles WHERE user_id = $1',
    [userId],
    { retryRead: true },
  );
  const row = profile.rows[0];
  const senderName = String(row?.display_name ?? '').trim()
    || String(row?.email ?? '').split('@')[0]
    || 'Membre Koinonia';
  const senderRole = membership.role === 'moderator' ? 'moderator' : 'member';
  const id = randomUUID();
  const audioKey = `community-voices/${community.id}/${id}.${ext}`;
  await r2.uploadBuffer(audioKey, bytes, storedMime);

  const safeDuration =
    typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0
      ? Math.round(durationMs)
      : null;
  const body = caption?.trim() || 'Message vocal';

  const inserted = await pool.query(
    `INSERT INTO koinonia_community_messages
       (id, community_id, sender_user_id, sender_name, sender_role, body, audio_key, audio_duration_ms, audio_mime)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id, community_id, sender_name, sender_role, body, audio_key, audio_duration_ms, pinned_at, created_at`,
    [id, community.id, userId, senderName, senderRole, body, audioKey, safeDuration, storedMime],
  );
  await pool.query(
    'UPDATE koinonia_community_members SET last_read_at = now() WHERE community_id = $1 AND user_id = $2',
    [community.id, userId],
  );
  wakeCommunityNotifications();
  return mapCommunityMessageRow({ ...inserted.rows[0]!, sender_user_id: userId }, userId);
}

export async function serveCommunityMessageAudio(
  pool: Database,
  r2: R2Storage | null,
  communityId: string,
  messageId: string,
  request: Request,
): Promise<Response | undefined> {
  const res = await pool.query(
    'SELECT audio_key, audio_mime FROM koinonia_community_messages WHERE community_id = $1 AND id = $2',
    [communityId.trim().toLowerCase(), messageId],
    { retryRead: true },
  );
  const row = res.rows[0];
  if (!row?.audio_key) return undefined;
  return serveR2Audio(request, r2, String(row.audio_key), row.audio_mime ? String(row.audio_mime) : null);
}

async function assertMobileModeratorAccess(pool: Database, communityId: string, userId: string) {
  const access = await assertMobileMemberAccess(pool, communityId, userId);
  if (access.membership.role !== 'moderator') {
    throw new CommunityDomainError('Action réservée aux animateurs du groupe.', 403);
  }
  return access;
}

export async function listCommunityMembersForModerator(
  pool: Database,
  communityId: string,
  moderatorUserId: string,
): Promise<{ readOnly: boolean; members: ModeratorMemberRecord[] }> {
  const { community } = await assertMobileModeratorAccess(pool, communityId, moderatorUserId);
  const res = await pool.query(
    `SELECT cm.user_id, cm.status, cm.role, cm.created_at,
            COALESCE(NULLIF(TRIM(p.display_name), ''), SPLIT_PART(p.email, '@', 1), 'Membre Koinonia') AS display_name
     FROM koinonia_community_members cm
     LEFT JOIN koinonia_profiles p ON p.user_id = cm.user_id
     WHERE cm.community_id = $1
       AND cm.status IN ('pending', 'member')
     ORDER BY CASE cm.status WHEN 'pending' THEN 0 ELSE 1 END,
              CASE cm.role WHEN 'moderator' THEN 0 ELSE 1 END,
              cm.created_at ASC`,
    [community.id],
    { retryRead: true },
  );
  return {
    readOnly: Boolean(community.read_only),
    members: res.rows.map(row => ({
      userId: String(row.user_id),
      displayName: String(row.display_name),
      status: row.status as MembershipStatus,
      role: row.role === 'moderator' ? 'moderator' : 'member',
      createdAt: toIsoString(row.created_at as string | Date),
    })),
  };
}

export async function moderateCommunityMember(
  pool: Database,
  communityId: string,
  moderatorUserId: string,
  targetUserId: string,
  status: 'member' | 'rejected' | 'suspended',
  reason = '',
): Promise<ModeratorMemberRecord> {
  const { community } = await assertMobileModeratorAccess(pool, communityId, moderatorUserId);
  if (targetUserId === moderatorUserId) {
    throw new CommunityDomainError('Vous ne pouvez pas modifier votre propre statut depuis la modération.', 400);
  }
  const existing = await pool.query(
    'SELECT status, role FROM koinonia_community_members WHERE community_id = $1 AND user_id = $2',
    [community.id, targetUserId],
    { retryRead: true },
  );
  const target = existing.rows[0] as { status: MembershipStatus; role: MemberCommunityRole } | undefined;
  if (!target) {
    throw new CommunityDomainError('Membre introuvable dans cette communauté.', 404);
  }
  if (target.role === 'moderator') {
    throw new CommunityDomainError('Vous ne pouvez pas modérer un autre animateur.', 403);
  }
  const res = await pool.query(
    `UPDATE koinonia_community_members
     SET status = $3, decision_reason = $4, decided_at = now(), updated_at = now()
     WHERE community_id = $1 AND user_id = $2
     RETURNING user_id, status, role, created_at`,
    [community.id, targetUserId, status, reason.trim()],
  );
  const prof = await pool.query(
    `SELECT COALESCE(NULLIF(TRIM(display_name), ''), SPLIT_PART(email, '@', 1), 'Membre Koinonia') AS display_name
     FROM koinonia_profiles WHERE user_id = $1`,
    [targetUserId],
    { retryRead: true },
  );
  const updated = res.rows[0]!;
  return {
    userId: String(updated.user_id),
    displayName: String(prof.rows[0]?.display_name ?? 'Membre Koinonia'),
    status: updated.status as MembershipStatus,
    role: updated.role === 'moderator' ? 'moderator' : 'member',
    createdAt: toIsoString(updated.created_at as string | Date),
  };
}

export async function setCommunityReadOnlyByModerator(
  pool: Database,
  communityId: string,
  moderatorUserId: string,
  readOnly: boolean,
): Promise<boolean> {
  const { community } = await assertMobileModeratorAccess(pool, communityId, moderatorUserId);
  await pool.query(
    'UPDATE koinonia_communities SET read_only = $2, updated_at = now() WHERE id = $1',
    [community.id, readOnly],
  );
  return readOnly;
}

export async function deleteCommunityMessageByMemberOrModerator(
  pool: Database,
  r2: R2Storage | null,
  communityId: string,
  userId: string,
  messageId: string,
): Promise<boolean> {
  const { community, membership } = await assertMobileMemberAccess(pool, communityId, userId);
  const existing = await pool.query(
    'SELECT id, sender_user_id, audio_key FROM koinonia_community_messages WHERE community_id = $1 AND id = $2',
    [community.id, messageId],
    { retryRead: true },
  );
  const msg = existing.rows[0];
  if (!msg) return false;
  if (membership.role !== 'moderator' && msg.sender_user_id !== userId) {
    throw new CommunityDomainError('Seuls les animateurs peuvent supprimer le message d’un autre membre.', 403);
  }
  await pool.query(
    'DELETE FROM koinonia_community_messages WHERE community_id = $1 AND id = $2',
    [community.id, messageId],
  );
  if (msg.audio_key && r2) {
    await r2.deleteKeys([String(msg.audio_key)]).catch(() => {});
  }
  return true;
}

export async function pinCommunityMessageByModerator(
  pool: Database,
  communityId: string,
  moderatorUserId: string,
  messageId: string,
  pinned: boolean,
): Promise<CommunityMessageRecord> {
  const { community } = await assertMobileModeratorAccess(pool, communityId, moderatorUserId);
  if (pinned) {
    await pool.query(
      'UPDATE koinonia_community_messages SET pinned_at = NULL, pinned_by = NULL WHERE community_id = $1 AND pinned_at IS NOT NULL',
      [community.id],
    );
  }
  const res = await pool.query(
    `UPDATE koinonia_community_messages
     SET pinned_at = CASE WHEN $3 THEN now() ELSE NULL END,
         pinned_by = CASE WHEN $3 THEN $4 ELSE NULL END
     WHERE community_id = $1 AND id = $2
     RETURNING id, community_id, sender_user_id, sender_name, sender_role, body, audio_key, audio_duration_ms, pinned_at, created_at`,
    [community.id, messageId, pinned, moderatorUserId],
  );
  if (!res.rows[0]) {
    throw new CommunityDomainError('Message introuvable.', 404);
  }
  return mapCommunityMessageRow(res.rows[0], moderatorUserId);
}
