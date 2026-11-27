import 'dotenv/config';
import { readdir, stat } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { compressBreakfastVideo, formatBytes } from '../src/video-compression.js';

function parseArgs(argv: string[]) {
  const positional: string[] = [];
  let outDir: string | undefined;
  let crf = 28;
  let maxRate = '900k';

  for (const arg of argv) {
    if (arg.startsWith('--out=')) outDir = resolve(arg.slice(6));
    else if (arg.startsWith('--crf=')) crf = Number(arg.slice(6)) || 28;
    else if (arg.startsWith('--maxrate=')) maxRate = arg.slice(10) || '900k';
    else if (!arg.startsWith('--')) positional.push(arg);
  }

  return { input: positional[0], outDir, crf, maxRate };
}

async function run() {
  const { input, outDir, crf, maxRate } = parseArgs(process.argv.slice(2));
  if (!input) {
    console.error('Usage : npm run media:compress -- <fichier-video-ou-dossier> [--out=<dossier>] [--crf=28] [--maxrate=900k]');
    process.exitCode = 1;
    return;
  }

  const target = resolve(input);
  const info = await stat(target);
  const files: string[] = [];

  if (info.isDirectory()) {
    const entries = await readdir(target);
    for (const entry of entries) {
      if (/\.(mp4|mov|mkv|webm|avi)$/i.test(entry)) {
        files.push(join(target, entry));
      }
    }
  } else {
    files.push(target);
  }

  if (!files.length) {
    console.log('Aucune vidéo trouvée à compresser.');
    return;
  }

  let totalBefore = 0;
  let totalAfter = 0;

  for (const file of files) {
    const stem = basename(file, extname(file)).replace(/[^a-zA-Z0-9_-]+/g, '-').toLowerCase();
    const dest = outDir ? join(outDir, stem) : resolve('.data', 'compressed', stem);
    console.log(`\nCompression de ${basename(file)} (CRF=${crf}, maxrate=${maxRate})...`);
    const result = await compressBreakfastVideo(file, dest, { crf, maxRate });
    totalBefore += result.originalBytes;
    totalAfter += result.compressedBytes;

    console.log(`  Durée        : ${result.durationSeconds}s`);
    console.log(`  Taille avant : ${formatBytes(result.originalBytes)}`);
    console.log(`  Taille après : ${formatBytes(result.compressedBytes)} (-${result.savedPercent}%)`);
    console.log(`  Vidéo prête  : ${result.videoPath}`);
    if (result.audioPath) console.log(`  Audio MP3    : ${result.audioPath}`);
    if (result.thumbnailPath) console.log(`  Miniature    : ${result.thumbnailPath}`);
  }

  const totalSaved = Math.max(0, totalBefore - totalAfter);
  const pct = totalBefore > 0 ? Math.round((totalSaved / totalBefore) * 100) : 0;
  console.log(`\nTerminé (${files.length} vidéo(s)) : ${formatBytes(totalBefore)} -> ${formatBytes(totalAfter)} (économisé ${formatBytes(totalSaved)}, -${pct}% sur votre quota Cloudflare R2 de 10 Go).`);
}

await run();
