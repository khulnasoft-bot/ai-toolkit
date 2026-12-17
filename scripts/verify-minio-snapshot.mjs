#!/usr/bin/env node
/**
 * Live MinIO/S3 verification for gap #3 (OPEN-ISSUES).
 *
 * Prereqs:
 *   docker compose -f infra/compose/docker-compose.yml up -d minio
 *   export AITK_S3_ENDPOINT=http://localhost:9000
 *   export AITK_S3_BUCKET=aitk-artifacts
 *   export AITK_S3_ACCESS_KEY=aitk
 *   export AITK_S3_SECRET_KEY=aitk-minio
 *   export AITK_S3_REGION=us-east-1
 *
 * Runs:
 *   node scripts/verify-minio-snapshot.mjs
 */
import { execSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createS3ObjectStore } from '../packages/platform/object-store/dist/index.mjs';
import {
  acquireSnapshot,
  indexRepository,
} from '../services/repository-indexer/dist/index.mjs';

const endpoint = process.env.AITK_S3_ENDPOINT;
if (!endpoint) {
  console.error('set AITK_S3_ENDPOINT (and bucket/key/secret) to run');
  process.exit(2);
}

const store = createS3ObjectStore({
  bucket: process.env.AITK_S3_BUCKET ?? 'aitk-artifacts',
  endpoint,
  region: process.env.AITK_S3_REGION ?? 'us-east-1',
  accessKeyId: process.env.AITK_S3_ACCESS_KEY ?? 'aitk',
  secretAccessKey: process.env.AITK_S3_SECRET_KEY ?? 'aitk-minio',
  forcePathStyle: true,
});

const dir = await mkdtemp(path.join(tmpdir(), 'aitk-minio-live-'));
try {
  execSync(
    'git init -q && git config user.email t@t.com && git config user.name t',
    {
      cwd: dir,
    },
  );
  await writeFile(path.join(dir, 'hello.txt'), 'hello\n');
  execSync('git add -A && git commit -q -m init', { cwd: dir });
  const sha = execSync('git rev-parse HEAD', {
    cwd: dir,
    encoding: 'utf8',
  }).trim();
  const request = { repositoryId: 'repo_minio_live', url: dir, commitSha: sha };

  // Miss: clone + publish tarball.
  const first = await acquireSnapshot(request, { objectStore: store });
  console.log('first (miss):', {
    uri: !!first.uri,
    tarballSha256: first.tarballSha256,
  });
  await first.dispose();

  // Hit: extract from object store, no clone.
  const second = await acquireSnapshot(request, { objectStore: store });
  console.log('second (hit):', { tarballSha256: second.tarballSha256 });
  await second.dispose();

  // indexRemote roundtrip (persists index + snapshot tarball).
  const index = await indexRepository().indexRemote(
    { ...request, source: 'remote' },
    { workDir: dir, objectStore: store },
  );
  console.log('indexRemote:', {
    commitSha: index.commitSha,
    uri: index.indexUri,
    fileCount: index.fileCount,
  });

  console.log('OK');
} finally {
  await rm(dir, { recursive: true, force: true });
}
