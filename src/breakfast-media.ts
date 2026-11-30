import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { breakfastMediaKey, type R2Storage } from './r2.js';
import { classifyMedia, ensureVideoPoster } from './media-library.js';

const media = {
  video: { file: 'video.mp4', contentType: 'video/mp4', extension: 'mp4' },
  pdf: { file: 'document.pdf', contentType: 'application/pdf', extension: 'pdf' },
  cover: { file: 'cover.jpg', contentType: 'image/jpeg', extension: 'jpg' },
  thumbnail: { file: 'thumbnail.jpg', contentType: 'image/jpeg', extension: 'jpg' },
  audio: { file: 'audio.mp3', contentType: 'audio/mpeg', extension: 'mp3' },
} as const;

type MediaType = keyof typeof media;

export function isBreakfastMediaType(type: string): type is MediaType {
  return type === 'video' || type === 'audio' || type === 'thumbnail' || type === 'cover' || type === 'pdf';
}

function mediaPath(dataDir: string, id: string, type: MediaType) {
  return join(dataDir, 'breakfasts', id, media[type].file);
}

function isMissing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR';
}

function byteRange(header: string | null, size: number) {
  const match = header?.match(/^bytes=(\d*)-(\d*)$/i);
  // The server serves the whole resource for unsupported range units or multipart requests.
  if (!match || (!match[1] && !match[2])) return undefined;
  const suffix = !match[1];
  const start = suffix ? Math.max(0, size - Number(match[2])) : Number(match[1]);
  const end = suffix || !match[2] ? size - 1 : Math.min(Number(match[2]), size - 1);
  return start < size && start <= end ? { start, end } : null;
}

export async function serveBreakfastMedia(
  request: Request, dataDir: string, id: string, type: MediaType, attachment: boolean,
  options: { r2?: R2Storage | null; keyOverride?: string | null; videoKey?: string | null; private?: boolean } = {},
) {
  const videoKey = type === 'thumbnail' ? options.videoKey : undefined;
  if (options.keyOverride === null && !videoKey) return null;
  const localKey = breakfastMediaKey(id, media[type].file);
  if (options.r2) {
    let key = options.keyOverride ?? localKey;
    let meta = options.keyOverride === null ? null : await options.r2.headObject(key);
    if (!meta && videoKey) {
      const posterKey = await ensureVideoPoster(options.r2, videoKey);
      if (posterKey) {
        key = posterKey;
        meta = await options.r2.headObject(key);
      }
    }
    if (meta) {
      const { extension, contentType } = media[type];
      const resolvedContentType = meta.contentType || classifyMedia(key)?.mime || contentType;
      if (request.method === 'HEAD') {
        const headers = new Headers({
          'Accept-Ranges': 'bytes',
          'Content-Type': resolvedContentType,
          'Content-Disposition': `${attachment ? 'attachment' : 'inline'}; filename="koinonia-breakfast-${id}.${extension}"`,
          ...(meta.size > 0 ? { 'Content-Length': String(meta.size) } : {}),
        });
        return new Response(null, { status: 200, headers });
      }
      const signedUrl = await options.r2.getSignedMediaUrl(key, {
        ...(attachment ? { filename: `koinonia-breakfast-${id}.${extension}`, attachment } : {}),
        contentType: resolvedContentType,
        expiresIn: options.private ? 900 : 3600,
        private: options.private,
      });
      return new Response(null, {
        status: 302,
        headers: {
          Location: signedUrl,
          'Cache-Control': 'private, no-store',
        },
      });
    }
  }

  if (options.keyOverride && options.keyOverride !== localKey) return null;
  if (options.keyOverride === null && videoKey !== breakfastMediaKey(id, media.video.file)) return null;

  const file = await open(mediaPath(dataDir, id, type), 'r').catch(error => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (!file) return null;

  let streaming = false;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size === 0) return null;
    const { size } = info;
    const { contentType, extension } = media[type];
    const headers = new Headers({
      'Accept-Ranges': 'bytes',
      'Content-Type': contentType,
      'Content-Disposition': `${attachment ? 'attachment' : 'inline'}; filename="koinonia-breakfast-${id}.${extension}"`,
    });
    // We publish no validators. An If-Range request must receive the complete representation.
    const range = request.method === 'GET' && !request.headers.has('If-Range')
      ? byteRange(request.headers.get('Range'), size)
      : undefined;
    if (range === null) {
      headers.set('Content-Range', `bytes */${size}`);
      return new Response(null, { status: 416, headers });
    }
    const status = range ? 206 : 200;
    headers.set('Content-Length', String(range ? range.end - range.start + 1 : size));
    if (range) headers.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    if (request.method === 'HEAD') return new Response(null, { status, headers });

    const stream = file.createReadStream({ ...range, signal: request.signal });
    streaming = true;
    return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { status, headers });
  } finally {
    if (!streaming) await file.close();
  }
}
