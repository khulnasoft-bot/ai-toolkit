import { createFsObjectStore } from './fs-store';
import { createS3ObjectStore } from './s3-store';
import type { ObjectStore } from './types';

export interface ObjectStoreEnv {
  [key: string]: string | undefined;
}

/**
 * Composes an `ObjectStore` from environment variables:
 *
 * - `AITK_OBJECT_STORE=fs|s3` selects the backend (default `fs`).
 * - fs: `AITK_OBJECT_STORE_ROOT` (default `.aitk-objects`).
 * - s3: `AITK_S3_ENDPOINT`, `AITK_S3_BUCKET`, `AITK_S3_REGION`,
 *   `AITK_S3_ACCESS_KEY`, `AITK_S3_SECRET_KEY` (same convention as
 *   `scripts/verify-minio-snapshot.mjs`).
 *
 * Returns undefined when `AITK_OBJECT_STORE` is unset and no S3 endpoint is
 * configured — callers treat that as "object storage disabled".
 */
export function createObjectStoreFromEnv(
  env: ObjectStoreEnv = process.env,
): ObjectStore | undefined {
  const backend = env.AITK_OBJECT_STORE;
  if (backend === 's3' || (!backend && env.AITK_S3_ENDPOINT)) {
    const endpoint = env.AITK_S3_ENDPOINT;
    if (!endpoint) {
      throw new Error('AITK_OBJECT_STORE=s3 requires AITK_S3_ENDPOINT');
    }
    return createS3ObjectStore({
      bucket: env.AITK_S3_BUCKET ?? 'aitk-artifacts',
      endpoint,
      region: env.AITK_S3_REGION ?? 'us-east-1',
      accessKeyId: env.AITK_S3_ACCESS_KEY,
      secretAccessKey: env.AITK_S3_SECRET_KEY,
    });
  }
  if (backend === 'fs' || backend === undefined) {
    if (!backend && !env.AITK_OBJECT_STORE_ROOT) return undefined;
    return createFsObjectStore({
      root: env.AITK_OBJECT_STORE_ROOT ?? '.aitk-objects',
    });
  }
  throw new Error(`unsupported AITK_OBJECT_STORE '${backend}'`);
}
