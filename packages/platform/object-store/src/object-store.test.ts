import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createFsObjectStore } from './fs-store';
import { createS3ObjectStore } from './s3-store';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { force: true, recursive: true });
});

function tmpRoot() {
  const dir = mkdtempSync(join(tmpdir(), 'aitk-obj-'));
  dirs.push(dir);
  return dir;
}

describe('fs object store', () => {
  it('stores and retrieves objects with sha256 integrity', async () => {
    const store = createFsObjectStore({ root: tmpRoot() });
    const body = JSON.stringify({ hello: 'world' });
    const stored = await store.put({
      key: 'indexes/repo_1/abc/index.json',
      body,
      contentType: 'application/json',
    });
    expect(stored.sha256).toBe(createHash('sha256').update(body).digest('hex'));
    expect(stored.sizeBytes).toBe(body.length);
    expect(stored.uri).toContain('indexes/repo_1/abc/index.json');

    const got = await store.get('indexes/repo_1/abc/index.json');
    expect(got?.contentType).toBe('application/json');
    expect(new TextDecoder().decode(got!.body)).toBe(body);
    expect(await store.exists('indexes/repo_1/abc/index.json')).toBe(true);
    expect(await store.exists('missing.json')).toBe(false);
    expect(await store.get('missing.json')).toBeUndefined();
  });

  it('rejects keys that escape the store root', async () => {
    const store = createFsObjectStore({ root: tmpRoot() });
    for (const key of ['../escape', '/abs', 'a//b', 'a/../b', '']) {
      await expect(store.put({ key, body: 'x' })).rejects.toThrow(
        /invalid object key/,
      );
    }
  });
});

const s3Endpoint = process.env.AITK_S3_ENDPOINT;
const s3Suite = s3Endpoint ? describe : describe.skip;

s3Suite('s3 object store (MinIO/S3-compatible)', () => {
  it('roundtrips objects against a live endpoint', async () => {
    const store = createS3ObjectStore({
      bucket: process.env.AITK_S3_BUCKET ?? 'aitk-artifacts',
      endpoint: s3Endpoint,
      region: process.env.AITK_S3_REGION ?? 'us-east-1',
      accessKeyId: process.env.AITK_S3_ACCESS_KEY,
      secretAccessKey: process.env.AITK_S3_SECRET_KEY,
      forcePathStyle: true,
    });
    const key = `test/${Date.now()}.json`;
    const body = '{"s3":true}';
    const stored = await store.put({ key, body });
    expect(stored.uri).toMatch(/^s3:\/\//);
    expect(stored.sha256).toBe(createHash('sha256').update(body).digest('hex'));
    const got = await store.get(key);
    expect(new TextDecoder().decode(got!.body)).toBe(body);
    expect(await store.exists(key)).toBe(true);
    expect(await store.exists(`${key}-missing`)).toBe(false);
  });
});
