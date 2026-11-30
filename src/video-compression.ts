import { execFile } from 'node:child_process';
import { copyFile, mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type CompressionOptions = {
  /** Facteur qualité CRF H.264 (26–30 recommandé pour mobile & quota R2 10 Go). Défaut : 28 */
  crf?: number;
  /** Débit vidéo maximal (ex. '900k'). Défaut : '900k' */
  maxRate?: string;
  /** Largeur maximale (conserve l'orientation). Défaut : 1280 */
  maxWidth?: number;
  /** Hauteur maximale (conserve l'orientation). Défaut : 720 */
  maxHeight?: number;
  /** Extraire également l'audio MP3 pour l'écoute hors-ligne. Défaut : true */
  extractAudio?: boolean;
  /** Extraire une miniature JPEG. Défaut : true */
  extractThumbnail?: boolean;
};

export type CompressedVideoResult = {
  videoPath: string;
  audioPath?: string;
  thumbnailPath?: string;
  durationSeconds: number;
  originalBytes: number;
  compressedBytes: number;
  savedBytes: number;
  savedPercent: number;
  usedOriginalRemux: boolean;
};

export type VideoProbeInfo = {
  durationSeconds: number;
  hasAudio: boolean;
  width?: number;
  height?: number;
};

export async function probeVideo(filePath: string): Promise<VideoProbeInfo> {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-protocol_whitelist', 'file',
    '-show_entries', 'format=duration:stream=codec_type,width,height',
    '-of', 'json',
    filePath,
  ], { maxBuffer: 1024 * 1024, timeout: 30000 });

  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
  };

  const durationRaw = Number(parsed.format?.duration ?? 0);
  const durationSeconds = Number.isFinite(durationRaw) && durationRaw > 0 ? Math.round(durationRaw) : 0;
  const videoStream = parsed.streams?.find(s => s.codec_type === 'video');
  const hasAudio = Boolean(parsed.streams?.some(s => s.codec_type === 'audio'));

  return {
    durationSeconds,
    hasAudio,
    width: videoStream?.width,
    height: videoStream?.height,
  };
}

export async function extractVideoThumbnail(inputPath: string, outputPath: string, durationSeconds: number): Promise<void> {
  // On cherche une image après l’ouverture. Une vidéo très courte utilise sa première image.
  const positions = durationSeconds >= 4 ? ['3', '0'] : ['0'];
  for (const position of positions) {
    try {
      await execFileAsync('ffmpeg', [
        '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-protocol_whitelist', 'file',
        '-ss', position, '-i', inputPath, '-map', '0:V:0',
        '-frames:v', '1', '-vf', "scale='min(640,iw)':-2",
        '-threads', '1', '-q:v', '4', outputPath,
      ], { maxBuffer: 512 * 1024, timeout: 45000 });
      if ((await stat(outputPath)).size > 0) return;
    } catch {
      await rm(outputPath, { force: true });
    }
  }
  throw new Error('Impossible d’extraire une miniature de cette vidéo.');
}

/**
 * Compresse une vidéo (H.264 CRF + faststart) avant l'envoi vers Cloudflare R2
 * afin de préserver le quota gratuit de 10 Go tout en gardant une lecture fluide sur mobile.
 */
export async function compressBreakfastVideo(
  inputPath: string,
  outputDir: string,
  options: CompressionOptions = {},
): Promise<CompressedVideoResult> {
  await mkdir(outputDir, { recursive: true });
  const crf = Math.min(34, Math.max(18, options.crf ?? 28));
  const maxRate = options.maxRate ?? '900k';
  const maxWidth = options.maxWidth ?? 1280;
  const maxHeight = options.maxHeight ?? 720;
  const extractAudio = options.extractAudio ?? true;
  const extractThumbnail = options.extractThumbnail ?? true;

  const originalStat = await stat(inputPath);
  const originalBytes = originalStat.size;
  const probe = await probeVideo(inputPath);

  const encodedPath = join(outputDir, 'video-compressed.mp4');
  const finalVideoPath = join(outputDir, 'video.mp4');

  // Préserve le ratio d'aspect (portrait ou paysage) tout en garantissant des dimensions paires pour libx264.
  const scaleFilter = `scale='min(${maxWidth},iw)':'min(${maxHeight},ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2`;

  await execFileAsync('ffmpeg', [
    '-y',
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-protocol_whitelist', 'file',
    '-i', inputPath,
    '-map', '0:V:0',
    '-map', '0:a?',
    '-vf', scaleFilter,
    '-c:v', 'libx264',
    '-preset', 'fast',
    '-crf', String(crf),
    '-maxrate', maxRate,
    '-bufsize', '1800k',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '96k',
    '-ac', '2',
    '-ar', '44100',
    '-movflags', '+faststart',
    encodedPath,
  ], { maxBuffer: 4 * 1024 * 1024, timeout: 480000 });

  const encodedStat = await stat(encodedPath);
  let usedOriginalRemux = false;

  if (encodedStat.size >= originalBytes) {
    // La source était déjà très compressée : on la ré-empaquette simplement avec faststart sans l'alourdir.
    const remuxPath = join(outputDir, 'video-remux.mp4');
    try {
      await execFileAsync('ffmpeg', [
        '-y',
        '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-protocol_whitelist', 'file',
        '-i', inputPath,
        '-map', '0:V:0',
        '-map', '0:a?',
        '-c', 'copy',
        '-movflags', '+faststart',
        remuxPath,
      ], { maxBuffer: 4 * 1024 * 1024, timeout: 480000 });
      const remuxStat = await stat(remuxPath);
      if (remuxStat.size <= encodedStat.size) {
        await copyFile(remuxPath, finalVideoPath);
        usedOriginalRemux = true;
      } else {
        await copyFile(encodedPath, finalVideoPath);
      }
      await rm(remuxPath, { force: true });
    } catch {
      await copyFile(encodedPath, finalVideoPath);
    }
  } else {
    await copyFile(encodedPath, finalVideoPath);
  }
  await rm(encodedPath, { force: true });

  const finalStat = await stat(finalVideoPath);
  const compressedBytes = finalStat.size;
  const savedBytes = Math.max(0, originalBytes - compressedBytes);
  const savedPercent = originalBytes > 0 ? Math.round((savedBytes / originalBytes) * 100) : 0;

  let audioPath: string | undefined;
  if (extractAudio && probe.hasAudio) {
    const candidateAudio = join(outputDir, 'audio.mp3');
    try {
      await execFileAsync('ffmpeg', [
        '-y',
        '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-i', finalVideoPath,
        '-vn',
        '-c:a', 'libmp3lame',
        '-b:a', '96k',
        '-ar', '44100',
        candidateAudio,
      ], { maxBuffer: 2 * 1024 * 1024 });
      const audioStat = await stat(candidateAudio);
      if (audioStat.size > 0) audioPath = candidateAudio;
    } catch {
      await rm(candidateAudio, { force: true });
    }
  }

  let thumbnailPath: string | undefined;
  if (extractThumbnail) {
    const candidateThumb = join(outputDir, 'thumbnail.jpg');
    await extractVideoThumbnail(inputPath, candidateThumb, probe.durationSeconds);
    thumbnailPath = candidateThumb;
  }

  return {
    videoPath: finalVideoPath,
    audioPath,
    thumbnailPath,
    durationSeconds: probe.durationSeconds,
    originalBytes,
    compressedBytes,
    savedBytes,
    savedPercent,
    usedOriginalRemux,
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} o`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} Ko`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} Mo`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} Go`;
}
