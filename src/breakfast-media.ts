import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';

const media = {
  video: { file: 'video.mp4', contentType: 'video/mp4', extension: 'mp4' },
  audio: { file: 'audio.mp3', contentType: 'audio/mpeg', extension: 'mp3' },
} as const;

type MediaType = keyof typeof media;

export function isBreakfastMediaType(type: string): type is MediaType {
  return type === 'video' || type === 'audio';
}

function mediaPath(dataDir: string, id: string, type: MediaType) {
  return join(dataDir, 'breakfasts', id, media[type].file);
}

function isMissing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR';
}

export async function hasBreakfastMedia(dataDir: string, id: string, type: MediaType) {
  try {
    const file = await stat(mediaPath(dataDir, id, type));
    return file.isFile() && file.size > 0;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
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
) {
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
