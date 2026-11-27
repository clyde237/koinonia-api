import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { SEED_BREAKFAST_VIDEOS } from '../src/seed-breakfasts.js';

const sources = resolve(process.argv[2] ?? '../videos');
const dataDir = resolve(process.env.DATA_DIR ?? '.data');

async function importVideos() {
  await Promise.all(SEED_BREAKFAST_VIDEOS.flatMap(video => {
    const stem = video.source.replace('_visualization.mp4', '');
    return [
      access(join(sources, video.source)),
      access(join(sources, 'textes', stem + '.pdf')),
      access(join(sources, 'images', stem + '.jpeg')),
    ];
  }));
  for (const video of SEED_BREAKFAST_VIDEOS) {
    const stem = video.source.replace('_visualization.mp4', '');
    const pdf = join(sources, 'textes', stem + '.pdf');
    const extracted = execFileSync('pdftotext', ['-layout', '-enc', 'UTF-8', pdf, '-'], { encoding: 'utf8' });
    const blocks = extracted.replace(/\f/g, '\n').trim().split(/\n\s*\n/).map(block =>
      block.replace(/\s*\n\s*/g, ' ').trim()
    );
    if (blocks.length < 4 || blocks[2].toLocaleUpperCase('fr-FR') !== video.title.toLocaleUpperCase('fr-FR')) {
      throw new Error(`Le PDF ne correspond pas au Breakfast « ${video.title} ».`);
    }
    const text = blocks.slice(3).join('\n\n');
    const reading = {
      scriptureRef: blocks[0],
      summary: blocks[1],
      text,
      readTime: `${Math.max(1, Math.ceil(text.split(/\s+/).length / 200))} min de lecture`,
    };
    const directory = join(dataDir, 'breakfasts', video.id);
    await mkdir(directory, { recursive: true });
    const temporary = join(directory, `import-${randomUUID()}.mp4`);
    const thumbnail = join(directory, `import-${randomUUID()}.jpg`);
    try {
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', join(sources, video.source),
        '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', '-movflags', '+faststart', temporary,
      ], { stdio: 'inherit' });
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-ss', '3', '-i', temporary,
        '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '3', thumbnail,
      ], { stdio: 'inherit' });
      await copyFile(pdf, join(directory, 'document.pdf'));
      await copyFile(join(sources, 'images', stem + '.jpeg'), join(directory, 'cover.jpg'));
      const readingPath = join(directory, `reading-${randomUUID()}.json`);
      await writeFile(readingPath, JSON.stringify(reading, null, 2) + '\n', 'utf8');
      await rename(readingPath, join(directory, 'reading.json'));
      await rename(thumbnail, join(directory, 'thumbnail.jpg'));
      await rename(temporary, join(directory, 'video.mp4'));
      console.log(`Importé — ${video.title}`);
    } finally {
      await Promise.all([rm(temporary, { force: true }), rm(thumbnail, { force: true })]);
    }
  }
}

await importVideos();
