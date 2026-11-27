import { createWriteStream, createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { readFile, stat } from 'node:fs/promises';
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Config } from './config.js';

export const R2_FREE_QUOTA_BYTES = 10 * 1024 * 1024 * 1024; // 10 Go (abonnement gratuit Cloudflare R2)

export type R2Status = {
  configured: boolean;
  bucket?: string;
  totalBytes: number;
  objectCount: number;
  quotaBytes: number;
  publicUrl?: string;
};

export function isR2Configured(config: Pick<Config, 'R2_ACCOUNT_ID' | 'R2_ACCESS_KEY_ID' | 'R2_SECRET_ACCESS_KEY' | 'R2_BUCKET_NAME'>): boolean {
  return Boolean(
    config.R2_ACCOUNT_ID &&
    config.R2_ACCESS_KEY_ID &&
    config.R2_SECRET_ACCESS_KEY &&
    config.R2_BUCKET_NAME,
  );
}

export function breakfastMediaKey(id: string, filename: string) {
  return `breakfasts/${id}/${filename}`;
}

export function createR2Storage(config: Pick<Config, 'R2_ACCOUNT_ID' | 'R2_ACCESS_KEY_ID' | 'R2_SECRET_ACCESS_KEY' | 'R2_BUCKET_NAME' | 'R2_PUBLIC_URL'>) {
  if (!isR2Configured(config)) return null;

  const bucket = config.R2_BUCKET_NAME!;
  const publicBase = config.R2_PUBLIC_URL?.replace(/\/$/, '');
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${config.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: config.R2_ACCESS_KEY_ID!,
      secretAccessKey: config.R2_SECRET_ACCESS_KEY!,
    },
  });

  return {
    bucket,

    async uploadFile(key: string, filePath: string, contentType: string, metadata?: Record<string, string>): Promise<{ key: string; size: number }> {
      const info = await stat(filePath);
      await client.send(new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: createReadStream(filePath),
        Metadata: metadata,
        ContentLength: info.size,
        ContentType: contentType,
      }));
      return { key, size: info.size };
    },

    async uploadBuffer(key: string, body: Buffer | Uint8Array, contentType: string): Promise<{ key: string; size: number }> {
      await client.send(new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentLength: body.byteLength,
        ContentType: contentType,
      }));
      return { key, size: body.byteLength };
    },

    async exists(key: string): Promise<boolean> {
      try {
        const res = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return (res.ContentLength ?? 0) > 0;
      } catch {
        return false;
      }
    },

    async headObject(key: string): Promise<{ size: number; contentType?: string; metadata?: Record<string, string>; etag?: string } | null> {
      try {
        const res = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        const size = res.ContentLength ?? 0;
        return size > 0 ? { size, contentType: res.ContentType, metadata: res.Metadata, etag: res.ETag } : null;
      } catch (error) {
        if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return null;
        throw error;
      }
    },

    async deleteKeys(keys: (string | null | undefined)[]): Promise<void> {
      const valid = [...new Set(keys.filter((k): k is string => Boolean(k && k.trim())))];
      if (!valid.length) return;
      await client.send(new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: {
          Objects: valid.map(Key => ({ Key })),
          Quiet: true,
        },
      }));
    },

    async getSignedMediaUrl(
      key: string,
      options: { filename?: string; attachment?: boolean; contentType?: string; expiresIn?: number; private?: boolean } = {},
    ): Promise<string> {
      if (publicBase && !options.attachment && !options.private) {
        return `${publicBase}/${key.split('/').map(encodeURIComponent).join('/')}`;
      }
      const disposition = options.filename
        ? `${options.attachment ? 'attachment' : 'inline'}; filename="${options.filename}"`
        : undefined;
      return getSignedUrl(
        client,
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
          ...(disposition ? { ResponseContentDisposition: disposition } : {}),
          ...(options.contentType ? { ResponseContentType: options.contentType } : {}),
        }),
        { expiresIn: options.expiresIn ?? 3600 },
      );
    },

    async readText(key: string): Promise<string | undefined> {
      try {
        const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        return await res.Body?.transformToString('utf8');
      } catch {
        return undefined;
      }
    },

    async listObjects(cursor?: string) {
      const page = await client.send(new ListObjectsV2Command({
        Bucket: bucket,
        ContinuationToken: cursor,
      }));
      return {
        items: (page.Contents ?? []).flatMap(obj => obj.Key && obj.Size
          ? [{ key: obj.Key, size: obj.Size, modifiedAt: obj.LastModified?.toISOString() }]
          : []),
        nextCursor: page.IsTruncated ? page.NextContinuationToken : undefined,
      };
    },

    async downloadFile(key: string, filePath: string, etag?: string): Promise<void> {
      const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, IfMatch: etag }));
      if (!res.Body) throw new Error('Fichier R2 indisponible.');
      await pipeline(res.Body.transformToWebStream(), createWriteStream(filePath), { signal: AbortSignal.timeout(180000) });
    },

    async getUsageStats(): Promise<R2Status> {
      let totalBytes = 0;
      let objectCount = 0;
      let continuationToken: string | undefined;
      do {
        const page = await this.listObjects(continuationToken);
        for (const obj of page.items) {
          totalBytes += obj.size;
          objectCount++;
        }
        continuationToken = page.nextCursor;
      } while (continuationToken);

      return {
        configured: true,
        bucket,
        totalBytes,
        objectCount,
        quotaBytes: R2_FREE_QUOTA_BYTES,
        publicUrl: publicBase,
      };
    },
  };
}

export type R2Storage = NonNullable<ReturnType<typeof createR2Storage>>;

export async function uploadLocalFallbackFile(destPath: string, sourcePath: string): Promise<number> {
  const { copyFile, mkdir } = await import('node:fs/promises');
  const { dirname } = await import('node:path');
  await mkdir(dirname(destPath), { recursive: true });
  await copyFile(sourcePath, destPath);
  const info = await stat(destPath);
  return info.size;
}

export async function readLocalBytes(path: string): Promise<Buffer> {
  return readFile(path);
}
