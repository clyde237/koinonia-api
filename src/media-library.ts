import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Database } from './db.js';
import type { R2Storage } from './r2.js';
import type { MediaKeysPatch } from './breakfasts-repository.js';
import {
  createMediaJob,
  finalizeJobAttachments,
  updateMediaJob,
  type MediaJobRecord,
} from './media-jobs.js';
import { compressBreakfastVideo, extractVideoThumbnail, probeVideo, type CompressionStage } from './video-compression.js';
import { assignMediaFolder } from './media-folders.js';

export const MEDIA_FILE_LIMIT = 500 * 1024 * 1024;
const SMALL_FILE_LIMIT = 25 * 1024 * 1024;

const mimeByExtension = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', m4v: 'video/mp4',
  pdf: 'application/pdf', mp3: 'audio/mpeg',
} as const;

export type MediaKind = 'image' | 'video' | 'pdf' | 'audio';
export type MediaReferences = { cover?: string | null; video?: string | null; pdf?: string | null };
export class InvalidMediaError extends Error {}
export class MediaTooLargeError extends InvalidMediaError {}

export function classifyMedia(key: string) {
  if (!key || Buffer.byteLength(key) > 1024 || /[\x00-\x1f\x7f\\]/.test(key) ||
      key.split('/').some(segment => !segment || segment === '.' || segment === '..')) return undefined;
  const extension = extname(key).slice(1).toLowerCase();
  if (!Object.hasOwn(mimeByExtension, extension)) return undefined;
  const mime = mimeByExtension[extension as keyof typeof mimeByExtension];
  const kind: MediaKind = mime.startsWith('image/') ? 'image'
    : mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : 'pdf';
  return { kind, mime };
}

export function adminMediaUrl(key: string) {
  return '/api/admin/media/file?' + new URLSearchParams({ key });
}

function derivativeKeys(videoKey: string) {
  const directory = dirname(videoKey);
  const legacy = /^breakfasts\/[^/]+\/video\.mp4$/.test(videoKey);
  const managed = /^library\/video\/[a-f0-9-]{36}\/[^/]+\.mp4$/.test(videoKey);
  const digest = createHash('sha256').update(videoKey).digest('hex');
  return {
    thumbnail: managed ? `${directory}/_frame.jpg` : `library/previews/${digest}.jpg`,
    audio: managed ? `${directory}/_audio.mp3` : legacy ? `${directory}/audio.mp3` : undefined,
    legacyThumbnail: legacy ? `${directory}/thumbnail.jpg` : undefined,
  };
}

export function libraryItem(object: { key: string; size: number; modifiedAt?: string }) {
  const format = classifyMedia(object.key);
  if (!format || object.key.startsWith('library/previews/') || object.key.startsWith('library/books/') || object.key.startsWith('suggestions/') ||
      object.key.startsWith('community-voices/') ||
      (/^(?:library\/video\/[^/]+\/_frame|breakfasts\/[^/]+\/thumbnail)\.jpg$/i).test(object.key)) return undefined;
  const legacy = /^breakfasts\/([^/]+)\/(?:video|audio|cover|document)(\.[a-z0-9]+)$/i.exec(object.key);
  const name = legacy ? `${legacy[1].replaceAll('-', ' ')}${legacy[2]}` : basename(object.key);
  return {
    ...object, ...format, name, url: adminMediaUrl(object.key),
    thumbnailUrl: format.kind === 'video'
      ? '/api/admin/media/poster?' + new URLSearchParams({ key: object.key }) : undefined,
  };
}

export function validImage(bytes: Uint8Array, mime: string) {
  const header = Buffer.from(bytes);
  if (mime === 'image/jpeg') return header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
  if (mime === 'image/png') return header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  return header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP';
}

export function detectImageFormat(bytes: Uint8Array): { ext: 'jpg' | 'png' | 'webp'; mime: 'image/jpeg' | 'image/png' | 'image/webp' } | null {
  if (validImage(bytes, 'image/jpeg')) return { ext: 'jpg', mime: 'image/jpeg' };
  if (validImage(bytes, 'image/png')) return { ext: 'png', mime: 'image/png' };
  if (validImage(bytes, 'image/webp')) return { ext: 'webp', mime: 'image/webp' };
  return null;
}

export function importLibraryFile(storage: R2Storage, file: File, expectedKind?: MediaKind) {
  return importLibraryStream(storage, file.name, file.stream(), expectedKind, file.size);
}

async function processVideoUploadToStorage(
  storage: R2Storage,
  folder: string,
  inputPath: string,
  dir: string,
  safeName: string,
  onProgress?: (stage: CompressionStage | 'uploading', detail: string, progress: number) => void | Promise<void>,
) {
  const uploaded: string[] = [];
  try {
    const result = await compressBreakfastVideo(inputPath, folder, {
      onProgress,
    }).catch(() => {
      throw new InvalidMediaError('La vidéo ne peut pas être traitée. Vérifiez son format et la disponibilité de FFmpeg.');
    });
    await onProgress?.('uploading', 'Enregistrement dans le stockage média…', 88);
    // Le fichier principal arrive après les dérivés pour qu’une sélection ne voie jamais un import incomplet.
    const key = `${dir}/${safeName}.mp4`;
    const { thumbnail, audio } = derivativeKeys(key);
    const derivativeUploads: Promise<unknown>[] = [];
    if (result.thumbnailPath) {
      uploaded.push(thumbnail);
      derivativeUploads.push(storage.uploadFile(thumbnail, result.thumbnailPath, 'image/jpeg'));
    }
    if (result.audioPath && audio) {
      uploaded.push(audio);
      derivativeUploads.push(storage.uploadFile(audio, result.audioPath, 'audio/mpeg'));
    }
    const settled = await Promise.allSettled(derivativeUploads);
    const failed = settled.find((item): item is PromiseRejectedResult => item.status === 'rejected');
    if (failed) throw failed.reason;
    const object = await storage.uploadFile(key, result.videoPath, 'video/mp4', {
      duration: String(result.durationSeconds), 'original-bytes': String(result.originalBytes),
    });
    return {
      item: libraryItem(object)!,
      audioKey: result.audioPath && audio ? audio : undefined,
      thumbnailKey: result.thumbnailPath ? thumbnail : undefined,
      compression: {
        originalBytes: result.originalBytes, compressedBytes: result.compressedBytes,
        savedBytes: result.savedBytes, savedPercent: result.savedPercent,
        durationSeconds: result.durationSeconds, storage: 'r2' as const,
      },
    };
  } catch (error) {
    await storage.deleteKeys(uploaded).catch(() => {});
    throw error;
  }
}

function validateImportInputs(name: string, source: ReadableStream<Uint8Array>, expectedKind?: MediaKind, declaredSize?: number) {
  const filename = basename(name.replaceAll('\\', '/')).replace(/[\x00-\x1f\x7f]/g, '').normalize();
  const format = classifyMedia(filename);
  if (!format) throw new InvalidMediaError('Choisissez un fichier JPEG, PNG, WebP, MP4, MOV, WebM, M4V, MP3 ou PDF.');
  if (expectedKind && format.kind !== expectedKind) throw new InvalidMediaError('Ce format ne correspond pas au média attendu.');
  const limit = format.kind === 'video' ? MEDIA_FILE_LIMIT : SMALL_FILE_LIMIT;
  const tooLarge = () => new MediaTooLargeError('Le fichier dépasse la taille autorisée (vidéo 500 Mio, autres fichiers 25 Mio).');
  if (declaredSize !== undefined && declaredSize > limit) throw tooLarge();
  let size = 0;
  const bounded = source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > limit) throw tooLarge();
      controller.enqueue(chunk);
    },
    flush() {
      if (!size) throw new InvalidMediaError('Le fichier est vide.');
    },
  }));
  const dir = `library/${format.kind}/${randomUUID()}`;
  const ext = extname(filename);
  const safeName = filename.slice(0, -ext.length).slice(0, 120).trim() || 'fichier';
  return { filename, format, bounded, dir, ext, safeName, getSize: () => size };
}

async function importSmallLibraryAsset(
  storage: R2Storage,
  bounded: ReadableStream<Uint8Array>,
  format: { kind: MediaKind; mime: string },
  dir: string,
  safeName: string,
  ext: string,
) {
  const bytes = new Uint8Array(await new Response(bounded).arrayBuffer());
  const header = bytes.subarray(0, 12);
  const valid = format.kind === 'image' ? validImage(header, format.mime)
    : format.kind === 'pdf' ? Buffer.from(header).subarray(0, 5).toString() === '%PDF-'
    : (header[0] === 0xff && (header[1] & 0xe0) === 0xe0) || Buffer.from(header).subarray(0, 3).toString() === 'ID3';
  if (!valid) throw new InvalidMediaError('Le contenu du fichier ne correspond pas à son format.');
  const key = `${dir}/${safeName}${ext.toLowerCase()}`;
  const object = await storage.uploadBuffer(key, bytes, format.mime);
  return { item: libraryItem(object)! };
}

export async function importLibraryStream(
  storage: R2Storage, name: string, source: ReadableStream<Uint8Array>, expectedKind?: MediaKind, declaredSize?: number,
) {
  const { format, bounded, dir, ext, safeName } = validateImportInputs(name, source, expectedKind, declaredSize);
  if (format.kind !== 'video') {
    return importSmallLibraryAsset(storage, bounded, format, dir, safeName, ext);
  }

  const folder = await mkdtemp(join(tmpdir(), 'koinonia-media-'));
  try {
    const input = join(folder, 'input' + ext.toLowerCase());
    await pipeline(bounded, createWriteStream(input));
    const processed = await processVideoUploadToStorage(storage, folder, input, dir, safeName);
    return { item: processed.item, compression: processed.compression };
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}

export async function importLibraryFileAsync(
  storage: R2Storage,
  pool: Database | null | undefined,
  name: string,
  source: ReadableStream<Uint8Array>,
  expectedKind?: MediaKind,
  declaredSize?: number,
  createdBy?: string | null,
  existingJobId?: string,
  folderId?: string | null,
): Promise<{ job: MediaJobRecord }> {
  const { filename, format, bounded, dir, ext, safeName, getSize } = validateImportInputs(name, source, expectedKind, declaredSize);
  const jobId = existingJobId || randomUUID();
  const ensureJob = async (status: MediaJobRecord['status'], stageLabel: string, progress: number, originalBytes = 0) => {
    if (existingJobId) {
      const updated = await updateMediaJob(pool, storage, existingJobId, {
        status, stageLabel, progress, originalBytes,
      }, libraryItem);
      if (updated) return updated;
    }
    return createMediaJob(pool, storage, {
      id: jobId,
      kind: format.kind,
      filename,
      status,
      stageLabel,
      progress,
      originalBytes,
      createdBy,
    }, libraryItem);
  };

  if (format.kind !== 'video') {
    const uploaded = await importSmallLibraryAsset(storage, bounded, format, dir, safeName, ext);
    await assignMediaFolder(pool, uploaded.item.key, folderId, createdBy);
    await ensureJob('uploading', 'Enregistrement dans le stockage média…', 90, uploaded.item.size);
    const completed = (await updateMediaJob(pool, storage, jobId, {
      status: 'completed',
      stageLabel: 'Import terminé',
      progress: 100,
      mediaKey: uploaded.item.key,
      originalBytes: uploaded.item.size,
      compressedBytes: uploaded.item.size,
    }, libraryItem))!;
    return { job: completed };
  }

  const folder = await mkdtemp(join(tmpdir(), 'koinonia-media-'));
  const input = join(folder, 'input' + ext.toLowerCase());
  try {
    await pipeline(bounded, createWriteStream(input));
  } catch (error) {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
    if (existingJobId) {
      await updateMediaJob(pool, storage, existingJobId, {
        status: 'failed',
        stageLabel: 'Échec du téléversement',
        errorMessage: error instanceof Error ? error.message : 'Envoi interrompu.',
      }).catch(() => {});
    }
    throw error;
  }

  const initialJob = await ensureJob(
    'compressing',
    'Compression vidéo en cours…',
    25,
    getSize() || declaredSize || 0,
  );

  void (async () => {
    try {
      const processed = await processVideoUploadToStorage(
        storage,
        folder,
        input,
        dir,
        safeName,
        async (stage, detail, progress) => {
          await updateMediaJob(pool, storage, jobId, {
            status: stage,
            stageLabel: detail,
            progress,
          });
        },
      );
      await assignMediaFolder(pool, processed.item.key, folderId, createdBy);
      const completed = await updateMediaJob(pool, storage, jobId, {
        status: 'completed',
        stageLabel: 'Vidéo prête dans la médiathèque',
        progress: 100,
        mediaKey: processed.item.key,
        audioKey: processed.audioKey ?? null,
        thumbnailKey: processed.thumbnailKey ?? null,
        durationSeconds: processed.compression.durationSeconds,
        originalBytes: processed.compression.originalBytes,
        compressedBytes: processed.compression.compressedBytes,
      }, libraryItem);
      if (completed) {
        await finalizeJobAttachments(pool, storage, completed);
      }
    } catch (error) {
      const message = error instanceof Error && error.message
        ? error.message
        : 'Le traitement vidéo a échoué.';
      await updateMediaJob(pool, storage, jobId, {
        status: 'failed',
        stageLabel: 'Échec du traitement',
        errorMessage: message,
      }).catch(() => {});
    } finally {
      await rm(folder, { recursive: true, force: true }).catch(() => {});
    }
  })();

  return { job: initialJob };
}

export async function findVideoPoster(storage: R2Storage, videoKey: string) {
  const keys = derivativeKeys(videoKey);
  if (await storage.headObject(keys.thumbnail)) return keys.thumbnail;
  if (keys.legacyThumbnail && await storage.headObject(keys.legacyThumbnail)) return keys.legacyThumbnail;
  return undefined;
}

const pendingPosters = new WeakMap<R2Storage, Map<string, Promise<string | undefined>>>();

export function ensureVideoPoster(storage: R2Storage, videoKey: string): Promise<string | undefined> {
  let pending = pendingPosters.get(storage);
  if (!pending) {
    pending = new Map();
    pendingPosters.set(storage, pending);
  }
  const current = pending.get(videoKey);
  if (current) return current;
  const job = (async () => {
    const poster = await findVideoPoster(storage, videoKey);
    if (poster) return poster;
    try {
      return (await resolveLibraryVideo(storage, videoKey)).thumbnailKey ?? undefined;
    } catch (error) {
      if (error instanceof InvalidMediaError) return undefined;
      throw error;
    }
  })().finally(() => pending.delete(videoKey));
  pending.set(videoKey, job);
  return job;
}

async function resolveLibraryVideo(storage: R2Storage, key: string): Promise<MediaKeysPatch> {
  // Les pièces jointes du lecteur mobile utilisent le conteneur MP4.
  if (classifyMedia(key)?.mime !== 'video/mp4' || !/\.mp4$/i.test(key))
    throw new InvalidMediaError('Choisissez une vidéo MP4 pour ce Breakfast.');
  const object = await storage.headObject(key);
  if (!object) throw new InvalidMediaError('Cette vidéo est introuvable dans la médiathèque.');
  const keys = derivativeKeys(key);
  let thumbnailKey = await findVideoPoster(storage, key);
  let durationSeconds = Number(object.metadata?.duration) || undefined;
  if (!thumbnailKey || durationSeconds === undefined) {
    if (object.size > MEDIA_FILE_LIMIT) throw new InvalidMediaError('La vidéo dépasse la taille de traitement autorisée.');
    const folder = await mkdtemp(join(tmpdir(), 'koinonia-frame-'));
    try {
      const file = join(folder, 'video.mp4');
      await storage.downloadFile(key, file, object.etag);
      durationSeconds ??= (await probeVideo(file).catch(() => {
        throw new InvalidMediaError('Impossible de lire la vidéo sélectionnée.');
      })).durationSeconds;
      if (!thumbnailKey) {
        const thumbnailFile = join(folder, 'frame.jpg');
        await extractVideoThumbnail(file, thumbnailFile, durationSeconds).catch(() => {
          throw new InvalidMediaError('Impossible de créer une miniature à partir de cette vidéo.');
        });
        thumbnailKey = keys.thumbnail;
        await storage.uploadFile(thumbnailKey, thumbnailFile, 'image/jpeg');
      }
    } finally {
      await rm(folder, { recursive: true, force: true }).catch(() => {});
    }
  }
  return {
    videoKey: key, thumbnailKey,
    audioKey: keys.audio && await storage.headObject(keys.audio) ? keys.audio : null,
    durationSeconds,
    videoSizeBytes: object.size,
    videoOriginalBytes: Number(object.metadata?.['original-bytes']) || object.size,
  };
}

export async function resolveMediaReferences(storage: R2Storage, references: MediaReferences): Promise<MediaKeysPatch> {
  const patch: MediaKeysPatch = {};
  for (const [field, kind, column] of [['cover', 'image', 'coverKey'], ['pdf', 'pdf', 'pdfKey']] as const) {
    const key = references[field];
    if (key === null) patch[column] = null;
    if (typeof key === 'string') {
      if (libraryItem({ key, size: 0 })?.kind !== kind || !await storage.headObject(key)) {
        throw new InvalidMediaError('Le fichier sélectionné est introuvable ou son format est incompatible.');
      }
      patch[column] = key;
    }
  }
  if (typeof references.video === 'string') Object.assign(patch, await resolveLibraryVideo(storage, references.video));
  if (references.video === null) Object.assign(patch, {
    videoKey: null, audioKey: null, thumbnailKey: null,
    durationSeconds: 0, videoSizeBytes: 0, videoOriginalBytes: 0,
  });
  return patch;
}

/** Valide et résout une référence d'image facultative stockée sur R2. */
export async function resolveR2ImageKey(
  storage: R2Storage | null,
  imageRef: string | null | undefined,
): Promise<string | null | undefined> {
  if (imageRef === undefined) return undefined;
  if (imageRef === null || imageRef.trim() === '') return null;
  if (!storage) {
    throw new InvalidMediaError('Configurez le stockage média avant d’associer une image.');
  }
  const key = imageRef.trim();
  if (libraryItem({ key, size: 0 })?.kind !== 'image' || !(await storage.headObject(key))) {
    throw new InvalidMediaError('L’image sélectionnée est introuvable ou son format est incompatible.');
  }
  return key;
}

/** Sert une image R2 en HEAD ou redirection signée, sans exposer le bucket privé. */
export async function serveR2Image(
  request: Request,
  storage: R2Storage | null,
  imageKey: string | null,
  options: { private?: boolean } = {},
): Promise<Response | undefined> {
  if (!imageKey || !storage) return undefined;
  const format = classifyMedia(imageKey);
  if (!format || format.kind !== 'image') return undefined;
  const meta = await storage.headObject(imageKey);
  if (!meta) return undefined;

  const headers = new Headers({
    'Content-Type': meta.contentType || format.mime,
    'Content-Length': String(meta.size),
    'Cache-Control': options.private ? 'no-store' : 'public, max-age=86400',
  });
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers });

  const signed = await storage.getSignedMediaUrl(imageKey, {
    contentType: meta.contentType || format.mime,
    private: options.private,
  });
  return new Response(null, {
    status: 302,
    headers: { Location: signed, 'Cache-Control': options.private ? 'no-store' : 'public, max-age=300' },
  });
}

/** Sert un fichier audio privé (ex. note vocale) en HEAD ou redirection signée R2. */
export async function serveR2Audio(
  request: Request,
  storage: R2Storage | null,
  audioKey: string | null,
  mimeType: string | null = null,
): Promise<Response | undefined> {
  if (!audioKey || !storage) return undefined;
  const meta = await storage.headObject(audioKey);
  if (!meta) return undefined;
  const contentType = mimeType || meta.contentType || 'audio/mp4';

  const headers = new Headers({
    'Content-Type': contentType,
    'Content-Length': String(meta.size),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  });
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers });

  const signed = await storage.getSignedMediaUrl(audioKey, {
    contentType,
    private: true,
  });
  return new Response(null, {
    status: 302,
    headers: { Location: signed, 'Cache-Control': 'no-store' },
  });
}
