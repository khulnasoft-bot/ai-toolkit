import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import type { ObjectStore, PutObjectInput, StoredObject } from './types';

const CONTENT_TYPES: Record<string, string> = {
  '.json': 'application/json',
};

function contentTypeFor(key: string, explicit?: string): string | undefined {
  if (explicit) return explicit;
  const ext = key.slice(key.lastIndexOf('.'));
  return CONTENT_TYPES[ext];
}

/**
 * Filesystem-backed ObjectStore for development and tests. Keys are
 * store-relative paths (`a/b/c.json`); `..` segments and absolute keys are
 * rejected. URIs are `file://` absolute paths — meaningful only on the
 * host that wrote them.
 */
export function createFsObjectStore(options: { root: string }): ObjectStore {
  const root = resolve(options.root);

  function pathFor(key: string): string {
    if (
      !key ||
      key.startsWith('/') ||
      key.split('/').some(seg => seg === '' || seg === '..')
    ) {
      throw new Error(`invalid object key: ${key}`);
    }
    const path = resolve(join(root, key));
    if (path !== root && !path.startsWith(root + sep)) {
      throw new Error(`object key escapes store root: ${key}`);
    }
    return path;
  }

  return {
    async put(input: PutObjectInput): Promise<StoredObject> {
      const bytes =
        typeof input.body === 'string'
          ? new TextEncoder().encode(input.body)
          : input.body;
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const path = pathFor(input.key);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, bytes);
      return {
        uri: `file://${path}`,
        key: input.key,
        sha256,
        sizeBytes: bytes.byteLength,
        contentType: contentTypeFor(input.key, input.contentType),
      };
    },

    async get(key) {
      const path = pathFor(key);
      try {
        await stat(path);
      } catch {
        return undefined;
      }
      const body = await readFile(path);
      return { body: new Uint8Array(body), contentType: contentTypeFor(key) };
    },

    async exists(key) {
      try {
        await stat(pathFor(key));
        return true;
      } catch {
        return false;
      }
    },
  };
}
