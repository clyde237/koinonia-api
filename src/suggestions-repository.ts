import { randomBytes, randomUUID } from 'node:crypto';
import type { Admin } from './admin.js';
import type { Database } from './db.js';
import { detectImageFormat } from './media-library.js';
import type { R2Storage } from './r2.js';

export const SUGGESTION_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const SUGGESTION_TARGETS = ['app', 'admin', 'other'] as const;
export const SUGGESTION_KINDS = ['bug', 'improvement'] as const;
export const SUGGESTION_STATUSES = ['pending', 'done'] as const;

export type SuggestionTarget = typeof SUGGESTION_TARGETS[number];
export type SuggestionKind = typeof SUGGESTION_KINDS[number];
export type SuggestionStatus = typeof SUGGESTION_STATUSES[number];

export class SuggestionDomainError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

export type DbSuggestionRow = {
  id: string;
  reference_code: string;
  target: SuggestionTarget;
  kind: SuggestionKind;
  description: string;
  proposed_solution: string;
  image_key: string | null;
  status: SuggestionStatus;
  created_at: string | Date;
  resolved_at: string | Date | null;
  resolved_by: string | null;
};

export type PublicSuggestionReceipt = {
  id: string;
  referenceCode: string;
  target: SuggestionTarget;
  kind: SuggestionKind;
  status: SuggestionStatus;
  hasImage: boolean;
  createdAt: string;
};

export type AdminSuggestionRecord = {
  id: string;
  referenceCode: string;
  target: SuggestionTarget;
  kind: SuggestionKind;
  description: string;
  proposedSolution: string;
  hasImage: boolean;
  imageUrl?: string;
  status: SuggestionStatus;
  createdAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
};

const SELECT_SUGGESTION_COLUMNS = `
  id, reference_code, target, kind, description, proposed_solution,
  image_key, status, created_at, resolved_at, resolved_by
`;

function isoTimestamp(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function toAdminSuggestionRecord(row: DbSuggestionRow): AdminSuggestionRecord {
  const createdAt = isoTimestamp(row.created_at);
  return {
    id: row.id,
    referenceCode: row.reference_code,
    target: row.target,
    kind: row.kind,
    description: row.description,
    proposedSolution: row.proposed_solution ?? '',
    hasImage: Boolean(row.image_key),
    ...(row.image_key ? { imageUrl: `/api/admin/suggestions/${encodeURIComponent(row.id)}/image` } : {}),
    status: row.status,
    createdAt,
    ...(row.resolved_at ? { resolvedAt: isoTimestamp(row.resolved_at) } : {}),
    ...(row.resolved_by ? { resolvedBy: row.resolved_by } : {}),
  };
}

export function toPublicSuggestionReceipt(row: DbSuggestionRow): PublicSuggestionReceipt {
  return {
    id: row.id,
    referenceCode: row.reference_code,
    target: row.target,
    kind: row.kind,
    status: row.status,
    hasImage: Boolean(row.image_key),
    createdAt: isoTimestamp(row.created_at),
  };
}

/**
 * Persists a tester suggestion submitted from the public portal, uploading any optional screenshot to R2.
 */
export async function createPublicSuggestion(
  pool: Database,
  r2: R2Storage | null,
  input: {
    target: SuggestionTarget;
    kind: SuggestionKind;
    description: string;
    proposedSolution?: string;
    image?: File;
  },
): Promise<PublicSuggestionReceipt> {
  const id = randomUUID();
  const referenceCode = `SUG-${randomBytes(3).toString('hex').toUpperCase()}`;
  let imageKey: string | null = null;

  if (input.image) {
    if (!r2) {
      throw new SuggestionDomainError('Le stockage d’images n’est pas encore configuré sur le serveur.', 503);
    }
    if (input.image.size === 0) {
      throw new SuggestionDomainError('Le fichier image sélectionné est vide.', 400);
    }
    if (input.image.size > SUGGESTION_IMAGE_MAX_BYTES) {
      throw new SuggestionDomainError('La capture d’écran ne doit pas dépasser 5 Mo.', 400);
    }
    const bytes = new Uint8Array(await input.image.arrayBuffer());
    if (!bytes.byteLength || bytes.byteLength > SUGGESTION_IMAGE_MAX_BYTES) {
      throw new SuggestionDomainError('La capture d’écran ne doit pas dépasser 5 Mo.', 400);
    }
    const detected = detectImageFormat(bytes.subarray(0, 12));
    if (!detected) {
      throw new SuggestionDomainError('Format d’image non supporté. Utilisez JPEG, PNG ou WebP.', 400);
    }
    imageKey = `suggestions/${id}/${randomUUID()}.${detected.ext}`;
    await r2.uploadBuffer(imageKey, bytes, detected.mime);
  }

  try {
    const res = await pool.query(
      `INSERT INTO koinonia_suggestions (
        id, reference_code, target, kind, description, proposed_solution, image_key, status
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending')
      RETURNING ${SELECT_SUGGESTION_COLUMNS}`,
      [
        id,
        referenceCode,
        input.target,
        input.kind,
        input.description,
        input.proposedSolution ?? '',
        imageKey,
      ],
    );
    const created = res.rows[0] as DbSuggestionRow | undefined;
    if (!created) {
      throw new SuggestionDomainError('Impossible d’enregistrer la suggestion pour le moment.', 500);
    }
    return toPublicSuggestionReceipt(created);
  } catch (error) {
    if (imageKey && r2) {
      await r2.deleteKeys([imageKey]).catch(() => {});
    }
    throw error;
  }
}

export async function listAdminSuggestions(pool: Database): Promise<AdminSuggestionRecord[]> {
  const res = await pool.query(
    `SELECT ${SELECT_SUGGESTION_COLUMNS}
     FROM koinonia_suggestions
     ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, created_at DESC
     LIMIT 300`,
    [],
    { retryRead: true },
  );
  return (res.rows as DbSuggestionRow[]).map(toAdminSuggestionRecord);
}

export async function findSuggestionRow(pool: Database, id: string): Promise<DbSuggestionRow> {
  const res = await pool.query(
    `SELECT ${SELECT_SUGGESTION_COLUMNS}
     FROM koinonia_suggestions
     WHERE id = $1`,
    [id],
    { retryRead: true },
  );
  const row = res.rows[0] as DbSuggestionRow | undefined;
  if (!row) {
    throw new SuggestionDomainError('Suggestion introuvable.', 404);
  }
  return row;
}

export async function updateAdminSuggestionStatus(
  pool: Database,
  admin: Admin,
  id: string,
  status: SuggestionStatus,
): Promise<AdminSuggestionRecord> {
  const res = status === 'done'
    ? await pool.query(
      `UPDATE koinonia_suggestions
       SET status = 'done', resolved_at = COALESCE(resolved_at, now()), resolved_by = $2
       WHERE id = $1
       RETURNING ${SELECT_SUGGESTION_COLUMNS}`,
      [id, admin.user_id],
    )
    : await pool.query(
      `UPDATE koinonia_suggestions
       SET status = 'pending', resolved_at = NULL, resolved_by = NULL
       WHERE id = $1
       RETURNING ${SELECT_SUGGESTION_COLUMNS}`,
      [id],
    );
  const updated = res.rows[0] as DbSuggestionRow | undefined;
  if (!updated) {
    throw new SuggestionDomainError('Suggestion introuvable.', 404);
  }
  return toAdminSuggestionRecord(updated);
}

export async function deleteAdminSuggestion(
  pool: Database,
  r2: R2Storage | null,
  id: string,
): Promise<void> {
  const row = await findSuggestionRow(pool, id);
  const res = await pool.query(
    'DELETE FROM koinonia_suggestions WHERE id = $1 RETURNING id',
    [row.id],
  );
  if (!(res.rowCount ?? res.rows.length)) {
    throw new SuggestionDomainError('Suggestion introuvable.', 404);
  }
  if (row.image_key && r2) {
    await r2.deleteKeys([row.image_key]).catch(() => {});
  }
}
