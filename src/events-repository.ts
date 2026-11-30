import { randomBytes } from 'node:crypto';
import type { Database } from './db.js';
import { adminPermissions, type Admin } from './admin.js';
import { canAdministerCommunity, canManageAllCommunities, findCommunityById } from './communities-repository.js';
import { InvalidMediaError, resolveR2ImageKey } from './media-library.js';
import type { R2Storage } from './r2.js';

export type EventStatus = 'draft' | 'published' | 'archived';

export class EventDomainError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

export type DbEventRow = {
  id: string;
  title: string;
  description: string;
  event_date: string;
  event_time: string;
  location: string;
  image_key: string | null;
  status: EventStatus;
  featured: boolean;
  community_id?: string | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: string | Date;
  updated_at: string | Date;
};

export type AdminEventRecord = {
  id: string;
  title: string;
  description: string;
  eventDate: string;
  eventTime: string;
  location: string;
  status: EventStatus;
  featured: boolean;
  communityId?: string;
  hasImage: boolean;
  imageUrl?: string;
  createdBy?: string;
  updatedBy?: string;
  createdAt: string;
  updatedAt: string;
};

export type MobileEventRecord = {
  id: string;
  title: string;
  description: string;
  eventDate: string;
  eventTime: string;
  location: string;
  featured: boolean;
  imageUrl?: string;
};

const SELECT_EVENT_COLUMNS = `
  id, title, description, event_date, event_time, location, image_key,
  status, featured, created_by, updated_by, created_at, updated_at, community_id
`;

function isoTimestamp(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function versionTag(value: string | Date): string {
  return encodeURIComponent(String(new Date(value).getTime() || isoTimestamp(value)));
}

export function doualaTodayISO(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Douala',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export function assertValidEventDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) throw new EventDomainError('La date de l’événement est invalide.', 400);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw new EventDomainError('La date de l’événement n’existe pas dans le calendrier.', 400);
  }
  return value.trim();
}

export function assertValidEventTime(value: string): string {
  const match = /^(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) throw new EventDomainError('L’heure de l’événement doit être au format HH:mm.', 400);
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) {
    throw new EventDomainError('L’heure de l’événement est invalide.', 400);
  }
  return value.trim();
}

function slugifyEventTitle(title: string): string {
  const slug = title
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug.length >= 2 ? slug : `evt-${randomBytes(3).toString('hex')}`;
}

async function allocateEventId(pool: Database, title: string): Promise<string> {
  const base = slugifyEventTitle(title);
  if (!(await findEventById(pool, base))) return base;
  return `${base}-${randomBytes(3).toString('hex')}`;
}

async function resolveOptionalEventImage(
  storage: R2Storage | null,
  imageRef: string | null | undefined,
): Promise<string | null | undefined> {
  try {
    return await resolveR2ImageKey(storage, imageRef);
  } catch (error) {
    if (error instanceof InvalidMediaError) {
      throw new EventDomainError(error.message, 400);
    }
    throw error;
  }
}

export function toAdminEventRecord(row: DbEventRow): AdminEventRecord {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    eventDate: row.event_date,
    eventTime: row.event_time,
    location: row.location,
    status: row.status,
    featured: Boolean(row.featured),
    ...(row.community_id ? { communityId: row.community_id } : {}),
    hasImage: Boolean(row.image_key),
    imageUrl: row.image_key
      ? `/api/admin/events/${encodeURIComponent(row.id)}/image?v=${versionTag(row.updated_at)}`
      : undefined,
    createdBy: row.created_by ?? undefined,
    updatedBy: row.updated_by ?? undefined,
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at),
  };
}

export function toMobileEventRecord(row: DbEventRow): MobileEventRecord {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    eventDate: row.event_date,
    eventTime: row.event_time,
    location: row.location,
    featured: Boolean(row.featured),
    imageUrl: row.image_key
      ? `/api/events/${encodeURIComponent(row.id)}/image?v=${versionTag(row.updated_at)}`
      : undefined,
  };
}

export async function findEventById(pool: Database, id: string): Promise<DbEventRow | undefined> {
  const res = await pool.query(
    `SELECT ${SELECT_EVENT_COLUMNS}
     FROM koinonia_events WHERE id = $1`,
    [id.trim().toLowerCase()],
    { retryRead: true },
  );
  return res.rows[0] as DbEventRow | undefined;
}

async function assertEventScope(pool: Database, admin: Admin, communityId: string | null | undefined) {
  if (canManageAllCommunities(admin)) return;
  if (!communityId || !(await canAdministerCommunity(pool, admin, communityId))) {
    throw new EventDomainError('Cet événement est hors de vos communautés affectées.', 403);
  }
}

export async function findEventForAdmin(pool: Database, admin: Admin, id: string) {
  const event = await findEventById(pool, id);
  if (!event) throw new EventDomainError('Événement introuvable.', 404);
  await assertEventScope(pool, admin, event.community_id);
  return event;
}

export async function listAdminEvents(pool: Database, admin: Admin): Promise<AdminEventRecord[]> {
  const global = canManageAllCommunities(admin);
  const res = await pool.query(
    `SELECT ${SELECT_EVENT_COLUMNS}
     FROM koinonia_events
     ${global ? '' : 'WHERE community_id IN (SELECT community_id FROM koinonia_community_admins WHERE admin_user_id = $1)'}
     ORDER BY featured DESC, (status = 'published') DESC, (status = 'draft') DESC, event_date ASC, event_time ASC, updated_at DESC`,
    global ? [] : [admin.user_id],
    { retryRead: true },
  );
  return (res.rows as DbEventRow[]).map(toAdminEventRecord);
}

export async function listMobileEvents(pool: Database, today = doualaTodayISO()): Promise<MobileEventRecord[]> {
  const res = await pool.query(
    `SELECT ${SELECT_EVENT_COLUMNS}
     FROM koinonia_events
     WHERE status = 'published' AND event_date >= $1
     ORDER BY featured DESC, event_date ASC, event_time ASC, updated_at DESC`,
    [today],
    { retryRead: true },
  );
  return (res.rows as DbEventRow[]).map(toMobileEventRecord);
}

export async function createAdminEvent(
  pool: Database,
  storage: R2Storage | null,
  admin: Admin,
  input: {
    title: string;
    description: string;
    eventDate: string;
    eventTime: string;
    location: string;
    image?: string | null;
    status?: 'draft' | 'published';
    featured?: boolean;
    communityId?: string | null;
  },
): Promise<AdminEventRecord> {
  const communityId = input.communityId ?? null;
  await assertEventScope(pool, admin, communityId);
  if (communityId && !(await findCommunityById(pool, communityId))) {
    throw new EventDomainError('Communauté introuvable.', 400);
  }
  if (input.featured && !adminPermissions(admin.role).includes('events:feature')) {
    throw new EventDomainError('La mise à la une est réservée à l’administration.', 403);
  }
  const eventDate = assertValidEventDate(input.eventDate);
  const eventTime = assertValidEventTime(input.eventTime);
  const status: EventStatus = input.status === 'published' ? 'published' : 'draft';
  const featured = Boolean(input.featured);
  if (featured && status !== 'published') {
    throw new EventDomainError('Publiez l’événement pour pouvoir le mettre à la une.', 400);
  }

  const imageKey = (await resolveOptionalEventImage(storage, input.image)) ?? null;
  const id = await allocateEventId(pool, input.title);

  const queries: Array<{ text: string; parameters?: unknown[] }> = [];
  if (featured) {
    queries.push({
      text: 'UPDATE koinonia_events SET featured = false WHERE featured = true',
    });
  }
  queries.push({
    text: `INSERT INTO koinonia_events
           (id, title, description, event_date, event_time, location, image_key, status, featured, created_by, updated_by, community_id)
           SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, $11
           WHERE $12::boolean OR EXISTS (
             SELECT 1 FROM koinonia_community_admins WHERE community_id = $11 AND admin_user_id = $10
           ) RETURNING ${SELECT_EVENT_COLUMNS}`,
    parameters: [
      id,
      input.title.trim(),
      input.description.trim(),
      eventDate,
      eventTime,
      input.location.trim(),
      imageKey,
      status,
      featured,
      admin.user_id,
      communityId,
      canManageAllCommunities(admin),
    ],
  });

  const results = await pool.transaction(queries);
  const created = results.at(-1)?.rows[0] as DbEventRow | undefined;
  if (!created) throw new EventDomainError('Cette communauté n’est plus affectée à votre compte.', 403);
  return toAdminEventRecord(created);
}

export async function updateAdminEvent(
  pool: Database,
  storage: R2Storage | null,
  admin: Admin,
  id: string,
  patch: {
    title?: string;
    description?: string;
    eventDate?: string;
    eventTime?: string;
    location?: string;
    image?: string | null;
    status?: EventStatus;
    featured?: boolean;
    communityId?: string | null;
  },
): Promise<AdminEventRecord> {
  const current = await findEventForAdmin(pool, admin, id);
  const global = canManageAllCommunities(admin);
  const previousCommunity = current.community_id ?? null;
  const communityId = patch.communityId === undefined ? previousCommunity : patch.communityId;
  if (communityId !== previousCommunity) {
    if (!global) throw new EventDomainError('Seule l’administration peut déplacer un événement.', 403);
    if (communityId && !(await findCommunityById(pool, communityId))) {
      throw new EventDomainError('Communauté introuvable.', 400);
    }
  }
  const nextTitle = patch.title !== undefined ? patch.title.trim() : current.title;
  const nextDescription = patch.description !== undefined ? patch.description.trim() : current.description;
  const nextDate = patch.eventDate !== undefined ? assertValidEventDate(patch.eventDate) : current.event_date;
  const nextTime = patch.eventTime !== undefined ? assertValidEventTime(patch.eventTime) : current.event_time;
  const nextLocation = patch.location !== undefined ? patch.location.trim() : current.location;
  const nextStatus: EventStatus = patch.status ?? current.status;

  if (patch.featured !== undefined && nextStatus === 'published' &&
      !adminPermissions(admin.role).includes('events:feature')) {
    throw new EventDomainError('La mise à la une est réservée à l’administration.', 403);
  }
  if (patch.featured === true && nextStatus !== 'published') {
    throw new EventDomainError('Seul un événement publié peut être mis à la une.', 400);
  }
  const resolvedImage = await resolveOptionalEventImage(storage, patch.image);
  const nextImageKey = resolvedImage === undefined ? current.image_key : resolvedImage;

  const queries: Array<{ text: string; parameters?: unknown[] }> = [];
  if (patch.featured === true) {
    queries.push({
      text: 'UPDATE koinonia_events SET featured = false WHERE featured = true AND id <> $1',
      parameters: [current.id],
    });
  }
  queries.push({
    text: `UPDATE koinonia_events
           SET title = $2,
               description = $3,
               event_date = $4,
               event_time = $5,
               location = $6,
               image_key = $7,
               status = $8,
               featured = CASE WHEN $8 <> 'published' THEN false WHEN $9::boolean IS NULL THEN featured ELSE $9 END,
               updated_by = $10,
               community_id = $11,
               updated_at = now()
           WHERE id = $1 AND ($12::boolean OR (community_id IS NOT DISTINCT FROM $13 AND EXISTS (
             SELECT 1 FROM koinonia_community_admins
             WHERE community_id = koinonia_events.community_id AND admin_user_id = $10
           ))) RETURNING ${SELECT_EVENT_COLUMNS}`,
    parameters: [
      current.id,
      nextTitle,
      nextDescription,
      nextDate,
      nextTime,
      nextLocation,
      nextImageKey,
      nextStatus,
      patch.featured ?? null,
      admin.user_id,
      communityId,
      global,
      previousCommunity,
    ],
  });

  const results = await pool.transaction(queries);
  const updated = results.at(-1)?.rows[0] as DbEventRow | undefined;
  if (!updated) throw new EventDomainError('Cet événement n’est plus accessible.', 404);
  return toAdminEventRecord(updated);
}

export async function deleteAdminEvent(pool: Database, id: string, admin: Admin): Promise<void> {
  if (!adminPermissions(admin.role).includes('events:delete')) {
    throw new EventDomainError('La suppression est réservée aux administrateurs.', 403);
  }
  const event = await findEventForAdmin(pool, admin, id);
  const res = await pool.query(
    `DELETE FROM koinonia_events WHERE id = $1 AND ($2::boolean OR EXISTS (
      SELECT 1 FROM koinonia_community_admins
      WHERE community_id = koinonia_events.community_id AND admin_user_id = $3
    )) RETURNING id`,
    [event.id, canManageAllCommunities(admin), admin.user_id],
  );
  if (!(res.rowCount ?? res.rows.length)) {
    throw new EventDomainError('Événement introuvable.', 404);
  }
}
