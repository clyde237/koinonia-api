import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdir, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { SEED_BREAKFAST_VIDEOS } from '../src/seed-breakfasts.js';

const sources = resolve(process.argv[2] ?? '../videos');
const dataDir = resolve(process.env.DATA_DIR ?? '.data');

async function importVideos() {
  await Promise.all(SEED_BREAKFAST_VIDEOS.map(video => access(join(sources, video.source))));
  for (const video of SEED_BREAKFAST_VIDEOS) {
    const directory = join(dataDir, 'breakfasts', video.id);
    await mkdir(directory, { recursive: true });
    const temporary = join(directory, `import-${randomUUID()}.mp4`);
    try {
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', join(sources, video.source),
        '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', '-movflags', '+faststart', temporary,
      ], { stdio: 'inherit' });
      await rename(temporary, join(directory, 'video.mp4'));
      console.log(`Importé — ${video.title}`);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

await importVideos();
