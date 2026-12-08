import { randomUUID } from 'node:crypto';
import type { Database } from './db.js';

export type MediaFolderRecord = {
  id: string;
  name: string;
  parentId: string | null;
  createdAt: string;
  updatedAt: string;
};

type DbFolderRow = {
  id: string;
  name: string;
  parent_id: string | null;
  created_at: string | Date;
  updated_at: string | Date;
};

type DbFolderItemRow = {
  media_key: string;
  folder_id: string;
};

type MemoryFolderState = {
  folders: Map<string, MediaFolderRecord>;
  placements: Map<string, string>;
  jobFolders: Map<string, string | null>;
};

const memoryFolderStates = new WeakMap<Database, MemoryFolderState>();

function getMemoryState(pool: Database | null | undefined): MemoryFolderState {
  if (!pool) {
    return {
      folders: new Map(),
      placements: new Map(),
      jobFolders: new Map(),
    };
  }
  let state = memoryFolderStates.get(pool);
  if (!state) {
    state = {
      folders: new Map(),
      placements: new Map(),
      jobFolders: new Map(),
    };
    memoryFolderStates.set(pool, state);
  }
  return state;
}

function hasQueryPool(pool: Database | null | undefined): pool is Database {
  return Boolean(pool && typeof pool.query === 'function');
}

function isUndefinedRelationError(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code ?? '')
    : '';
  const message = error instanceof Error ? error.message : String(error ?? '');
  return code === '42P01' || code === '42703' || message.includes('koinonia_media_folders') || message.includes('does not exist');
}

function toIsoString(value: string | Date | null | undefined): string {
  if (!value) return new Date().toISOString();
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function rowToFolder(row: DbFolderRow): MediaFolderRecord {
  return {
    id: row.id,
    name: row.name,
    parentId: row.parent_id ?? null,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

export class MediaFolderError extends Error {
  status: 400 | 404 | 409;

  constructor(message: string, status: 400 | 404 | 409 = 400) {
    super(message);
    this.status = status;
  }
}

export function normalizeFolderName(rawName: string): string {
  const cleaned = rawName.trim().replace(/\s+/g, ' ');
  if (!cleaned) {
    throw new MediaFolderError('Le nom du dossier est requis.', 400);
  }
  if (cleaned.length > 80) {
    throw new MediaFolderError('Le nom du dossier ne doit pas dépasser 80 caractères.', 400);
  }
  if (/[/\\]/.test(cleaned) || cleaned === '.' || cleaned === '..') {
    throw new MediaFolderError('Le nom du dossier contient des caractères non autorisés.', 400);
  }
  return cleaned;
}

/**
 * Checks whether assigning `candidateParentId` to `folderId` creates a cycle in memory or SQL snapshot.
 */
export function wouldCreateFolderCycle(
  folders: Pick<MediaFolderRecord, 'id' | 'parentId'>[],
  folderId: string,
  candidateParentId: string | null,
): boolean {
  if (!candidateParentId) return false;
  if (candidateParentId === folderId) return true;
  const parentById = new Map(folders.map(folder => [folder.id, folder.parentId]));
  const seen = new Set<string>([folderId]);
  let cursor: string | null | undefined = candidateParentId;
  while (cursor) {
    if (seen.has(cursor)) return true;
    seen.add(cursor);
    cursor = parentById.get(cursor) ?? null;
  }
  return false;
}

function sortFolders(list: MediaFolderRecord[]): MediaFolderRecord[] {
  return [...list].sort((a, b) => a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' }));
}

async function listFoldersFromPool(pool: Database): Promise<MediaFolderRecord[]> {
  const result = await pool.query(
    `SELECT id, name, parent_id, created_at, updated_at
     FROM koinonia_media_folders
     ORDER BY lower(name) ASC, created_at ASC`,
    [],
    { retryRead: true },
  );
  return ((result.rows ?? []) as DbFolderRow[]).map(rowToFolder);
}

export async function listMediaFolderCatalogue(pool: Database | null | undefined): Promise<{
  folders: MediaFolderRecord[];
  placements: Map<string, string>;
}> {
  if (!hasQueryPool(pool)) {
    const state = getMemoryState(pool);
    return {
      folders: sortFolders([...state.folders.values()]),
      placements: new Map(state.placements),
    };
  }
  try {
    const [foldersResult, placementsResult] = await Promise.all([
      pool.query(
        `SELECT id, name, parent_id, created_at, updated_at
         FROM koinonia_media_folders
         ORDER BY lower(name) ASC, created_at ASC`,
        [],
        { retryRead: true },
      ),
      pool.query(
        `SELECT media_key, folder_id
         FROM koinonia_media_folder_items`,
        [],
        { retryRead: true },
      ),
    ]);
    const placements = new Map<string, string>();
    for (const row of (placementsResult.rows ?? []) as DbFolderItemRow[]) {
      if (row.media_key && row.folder_id) placements.set(row.media_key, row.folder_id);
    }
    return {
      folders: ((foldersResult.rows ?? []) as DbFolderRow[]).map(rowToFolder),
      placements,
    };
  } catch (error) {
    if (isUndefinedRelationError(error)) {
      const state = getMemoryState(pool);
      return {
        folders: sortFolders([...state.folders.values()]),
        placements: new Map(state.placements),
      };
    }
    throw error;
  }
}

export function attachFolderIdsToItems<T extends { key: string }>(
  items: T[],
  placements: Map<string, string>,
): Array<T & { folderId: string | null }> {
  return items.map(item => ({
    ...item,
    folderId: placements.get(item.key) ?? null,
  }));
}

async function assertFolderExistsAndNoSiblingConflict(
  folders: MediaFolderRecord[],
  name: string,
  parentId: string | null,
  excludeId?: string,
) {
  if (parentId && !folders.some(folder => folder.id === parentId)) {
    throw new MediaFolderError('Le dossier parent sélectionné est introuvable.', 404);
  }
  const normalizedTarget = name.toLocaleLowerCase('fr');
  const duplicate = folders.find(folder =>
    folder.id !== excludeId
    && folder.parentId === parentId
    && folder.name.toLocaleLowerCase('fr') === normalizedTarget,
  );
  if (duplicate) {
    throw new MediaFolderError('Un dossier portant ce nom existe déjà à cet emplacement.', 409);
  }
}

export async function createMediaFolder(
  pool: Database | null | undefined,
  input: { name: string; parentId?: string | null; createdBy?: string | null },
): Promise<MediaFolderRecord> {
  const name = normalizeFolderName(input.name);
  const parentId = input.parentId?.trim() || null;
  const now = new Date().toISOString();
  const folder: MediaFolderRecord = {
    id: randomUUID(),
    name,
    parentId,
    createdAt: now,
    updatedAt: now,
  };

  if (!hasQueryPool(pool)) {
    const state = getMemoryState(pool);
    const existing = [...state.folders.values()];
    await assertFolderExistsAndNoSiblingConflict(existing, name, parentId);
    state.folders.set(folder.id, folder);
    return folder;
  }

  const existing = await listFoldersFromPool(pool);
  await assertFolderExistsAndNoSiblingConflict(existing, name, parentId);
  const result = await pool.query(
    `INSERT INTO koinonia_media_folders (id, name, parent_id, created_by, created_at, updated_at)
     VALUES ($1, $2, $3, $4, now(), now())
     RETURNING id, name, parent_id, created_at, updated_at`,
    [folder.id, folder.name, folder.parentId, input.createdBy ?? null],
  );
  const row = (result.rows ?? [])[0] as DbFolderRow | undefined;
  return row ? rowToFolder(row) : folder;
}

export async function updateMediaFolder(
  pool: Database | null | undefined,
  folderId: string,
  patch: { name?: string; parentId?: string | null },
): Promise<MediaFolderRecord> {
  const nextNameRaw = patch.name !== undefined ? normalizeFolderName(patch.name) : undefined;
  const hasParentPatch = patch.parentId !== undefined;
  const nextParentRaw = hasParentPatch ? (patch.parentId?.trim() || null) : undefined;

  if (!hasQueryPool(pool)) {
    const state = getMemoryState(pool);
    const current = state.folders.get(folderId);
    if (!current) throw new MediaFolderError('Dossier introuvable.', 404);
    const nextParent = hasParentPatch ? (nextParentRaw ?? null) : current.parentId;
    const nextName = nextNameRaw ?? current.name;
    const all = [...state.folders.values()];
    if (hasParentPatch && wouldCreateFolderCycle(all, folderId, nextParent)) {
      throw new MediaFolderError('Impossible de déplacer un dossier dans lui-même ou dans l’un de ses sous-dossiers.', 400);
    }
    await assertFolderExistsAndNoSiblingConflict(all, nextName, nextParent, folderId);
    const updated: MediaFolderRecord = {
      ...current,
      name: nextName,
      parentId: nextParent,
      updatedAt: new Date().toISOString(),
    };
    state.folders.set(folderId, updated);
    return updated;
  }

  const all = await listFoldersFromPool(pool);
  const current = all.find(folder => folder.id === folderId);
  if (!current) throw new MediaFolderError('Dossier introuvable.', 404);
  const nextParent = hasParentPatch ? (nextParentRaw ?? null) : current.parentId;
  const nextName = nextNameRaw ?? current.name;
  if (hasParentPatch && wouldCreateFolderCycle(all, folderId, nextParent)) {
    throw new MediaFolderError('Impossible de déplacer un dossier dans lui-même ou dans l’un de ses sous-dossiers.', 400);
  }
  await assertFolderExistsAndNoSiblingConflict(all, nextName, nextParent, folderId);

  const result = await pool.query(
    `UPDATE koinonia_media_folders
     SET name = $2,
         parent_id = $3,
         updated_at = now()
     WHERE id = $1
     RETURNING id, name, parent_id, created_at, updated_at`,
    [folderId, nextName, nextParent],
  );
  const row = (result.rows ?? [])[0] as DbFolderRow | undefined;
  if (!row) throw new MediaFolderError('Dossier introuvable.', 404);
  return rowToFolder(row);
}

/**
 * Deletes a virtual folder without touching any media file in storage.
 * Direct child folders and media items are safely promoted to the deleted folder's parent (or root).
 */
export async function deleteMediaFolder(
  pool: Database | null | undefined,
  folderId: string,
): Promise<{ deletedId: string; movedToParentId: string | null }> {
  if (!hasQueryPool(pool)) {
    const state = getMemoryState(pool);
    const target = state.folders.get(folderId);
    if (!target) throw new MediaFolderError('Dossier introuvable.', 404);
    const nextParentId = target.parentId;
    for (const child of state.folders.values()) {
      if (child.parentId === folderId) {
        state.folders.set(child.id, { ...child, parentId: nextParentId, updatedAt: new Date().toISOString() });
      }
    }
    for (const [mediaKey, assignedFolderId] of state.placements.entries()) {
      if (assignedFolderId === folderId) {
        if (nextParentId) state.placements.set(mediaKey, nextParentId);
        else state.placements.delete(mediaKey);
      }
    }
    state.folders.delete(folderId);
    return { deletedId: folderId, movedToParentId: nextParentId };
  }

  const all = await listFoldersFromPool(pool);
  const target = all.find(folder => folder.id === folderId);
  if (!target) throw new MediaFolderError('Dossier introuvable.', 404);
  const nextParentId = target.parentId;

  const statements: { text: string; parameters?: unknown[] }[] = [
    {
      text: `UPDATE koinonia_media_folders
             SET parent_id = $2,
                 updated_at = now()
             WHERE parent_id = $1`,
      parameters: [folderId, nextParentId],
    },
    nextParentId
      ? {
        text: `UPDATE koinonia_media_folder_items
               SET folder_id = $2,
                   updated_at = now()
               WHERE folder_id = $1`,
        parameters: [folderId, nextParentId],
      }
      : {
        text: `DELETE FROM koinonia_media_folder_items
               WHERE folder_id = $1`,
        parameters: [folderId],
      },
    {
      text: `DELETE FROM koinonia_media_folders
             WHERE id = $1`,
      parameters: [folderId],
    },
  ];
  await pool.transaction(statements);
  return { deletedId: folderId, movedToParentId: nextParentId };
}

export async function assertFolderExists(
  pool: Database | null | undefined,
  folderId: string | null | undefined,
): Promise<string | null> {
  const clean = folderId?.trim() || null;
  if (!clean) return null;
  if (!hasQueryPool(pool)) {
    const state = getMemoryState(pool);
    if (!state.folders.has(clean)) {
      throw new MediaFolderError('Le dossier de destination est introuvable.', 404);
    }
    return clean;
  }
  const result = await pool.query(
    `SELECT id FROM koinonia_media_folders WHERE id = $1 LIMIT 1`,
    [clean],
    { retryRead: true },
  );
  if (!(result.rows ?? []).length) {
    throw new MediaFolderError('Le dossier de destination est introuvable.', 404);
  }
  return clean;
}

export async function moveMediaItemsToFolder(
  pool: Database | null | undefined,
  input: { keys: string[]; folderId: string | null; updatedBy?: string | null },
): Promise<{ movedCount: number; folderId: string | null }> {
  const uniqueKeys = [...new Set(input.keys.map(key => key.trim()).filter(Boolean))];
  if (!uniqueKeys.length) {
    throw new MediaFolderError('Sélectionnez au moins un fichier à déplacer.', 400);
  }
  if (uniqueKeys.length > 500) {
    throw new MediaFolderError('Vous ne pouvez pas déplacer plus de 500 fichiers à la fois.', 400);
  }
  const targetFolderId = await assertFolderExists(pool, input.folderId);

  if (!hasQueryPool(pool)) {
    const state = getMemoryState(pool);
    for (const key of uniqueKeys) {
      if (targetFolderId) state.placements.set(key, targetFolderId);
      else state.placements.delete(key);
    }
    return { movedCount: uniqueKeys.length, folderId: targetFolderId };
  }

  if (!targetFolderId) {
    await pool.query(
      `DELETE FROM koinonia_media_folder_items
       WHERE media_key = ANY($1::text[])`,
      [uniqueKeys],
    );
  } else {
    await pool.query(
      `INSERT INTO koinonia_media_folder_items (media_key, folder_id, updated_by, updated_at)
       SELECT key, $2, $3, now()
       FROM unnest($1::text[]) AS key
       ON CONFLICT (media_key) DO UPDATE SET
         folder_id = EXCLUDED.folder_id,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()`,
      [uniqueKeys, targetFolderId, input.updatedBy ?? null],
    );
  }
  return { movedCount: uniqueKeys.length, folderId: targetFolderId };
}

export async function assignMediaFolder(
  pool: Database | null | undefined,
  mediaKey: string,
  folderId: string | null | undefined,
  updatedBy?: string | null,
): Promise<void> {
  const cleanFolder = folderId?.trim() || null;
  if (!cleanFolder) return;
  try {
    await moveMediaItemsToFolder(pool, {
      keys: [mediaKey],
      folderId: cleanFolder,
      updatedBy: updatedBy ?? null,
    });
  } catch {
    // Non-bloquant : un média fraîchement importé reste accessible même si l'association échoue.
  }
}

export async function rememberMediaJobFolder(
  pool: Database | null | undefined,
  jobId: string,
  folderId: string | null | undefined,
): Promise<void> {
  const clean = folderId?.trim() || null;
  if (!clean) return;
  const state = getMemoryState(pool);
  state.jobFolders.set(jobId, clean);
  if (!hasQueryPool(pool)) return;
  try {
    await pool.query(
      `UPDATE koinonia_media_jobs
       SET folder_id = $2,
           updated_at = now()
       WHERE id = $1`,
      [jobId, clean],
    );
  } catch (error) {
    if (!isUndefinedRelationError(error)) throw error;
  }
}

export async function resolveMediaJobFolder(
  pool: Database | null | undefined,
  jobId: string | undefined,
  explicitFolderId?: string | null,
): Promise<string | null> {
  const cleanExplicit = explicitFolderId?.trim() || null;
  if (cleanExplicit) return cleanExplicit;
  if (!jobId) return null;
  const state = getMemoryState(pool);
  if (state.jobFolders.has(jobId)) {
    return state.jobFolders.get(jobId) ?? null;
  }
  if (!hasQueryPool(pool)) return null;
  try {
    const result = await pool.query(
      `SELECT folder_id FROM koinonia_media_jobs WHERE id = $1 LIMIT 1`,
      [jobId],
      { retryRead: true },
    );
    const row = (result.rows ?? [])[0] as { folder_id?: string | null } | undefined;
    return row?.folder_id ?? null;
  } catch (error) {
    if (!isUndefinedRelationError(error)) return null;
    return null;
  }
}
