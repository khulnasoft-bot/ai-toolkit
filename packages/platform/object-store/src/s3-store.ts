import { createHash } from 'node:crypto';
import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { ObjectStore, PutObjectInput, StoredObject } from './types';

export interface S3ObjectStoreOptions {
  bucket: string;
  /** S3 endpoint; set for MinIO/S3-compatible stores (e.g. http://localhost:9000). */
  endpoint?: string;
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  /** Required for MinIO and most S3-compatible endpoints. */
  forcePathStyle?: boolean;
}

/**
 * S3-compatible ObjectStore (AWS S3, MinIO, R2, …) via `@aws-sdk/client-s3`.
 * Credentials fall back to the SDK default chain when access keys are absent.
 */
export function createS3ObjectStore(
  options: S3ObjectStoreOptions,
): ObjectStore {
  const client = new S3Client({
    endpoint: options.endpoint,
    region: options.region ?? 'us-east-1',
    forcePathStyle: options.forcePathStyle ?? Boolean(options.endpoint),
    credentials:
      options.accessKeyId && options.secretAccessKey
        ? {
            accessKeyId: options.accessKeyId,
            secretAccessKey: options.secretAccessKey,
          }
        : undefined,
  });
  const { bucket } = options;

  return {
    async put(input: PutObjectInput): Promise<StoredObject> {
      const bytes =
        typeof input.body === 'string'
          ? new TextEncoder().encode(input.body)
          : input.body;
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: input.key,
          Body: bytes,
          ContentType: input.contentType,
        }),
      );
      return {
        uri: `s3://${bucket}/${input.key}`,
        key: input.key,
        sha256,
        sizeBytes: bytes.byteLength,
        contentType: input.contentType,
      };
    },

    async get(key) {
      try {
        const res = await client.send(
          new GetObjectCommand({ Bucket: bucket, Key: key }),
        );
        const body = await res.Body?.transformToByteArray();
        if (!body) return undefined;
        return {
          body: new Uint8Array(body),
          contentType: res.ContentType,
        };
      } catch (err) {
        const name = (err as { name?: string }).name;
        if (name === 'NoSuchKey' || name === 'NotFound') return undefined;
        throw err;
      }
    },

    async exists(key) {
      try {
        await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return true;
      } catch (err) {
        const name = (err as { name?: string }).name;
        if (name === 'NotFound' || name === 'NoSuchKey') return false;
        throw err;
      }
    },
  };
}
