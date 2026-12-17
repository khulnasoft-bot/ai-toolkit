import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createId, ID_PREFIXES } from '@ai-toolkit/platform-contracts';
import type { ObjectStore } from '@ai-toolkit/platform-object-store';

const execFileAsync = promisify(execFile);

const DEFAULT_TIMEOUT_MS = 300_000;
const SHA_PATTERN = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** Object-store key for a pinned snapshot tree tarball. */
export function snapshotTarballKey(
  repositoryId: string,
  commitSha: string,
): string {
  return `snapshots/${repositoryId}/${commitSha}/tree.tar`;
}

export interface SnapshotRequest {
  repositoryId: string;
  /**
   * Clone source: https(s), ssh/scp-like, or a local path (dev/test). The URL
   * is treated as trusted configuration — never pass agent- or
   * repository-controlled values here.
   */
  url: string;
  /** Commit SHA the snapshot must be materialized at. */
  commitSha: string;
  /** Parent directory for the checkout; a temp dir is used when omitted. */
  workDir?: string;
  /** Per-git-command timeout. */
  timeoutMs?: number;
}

/**
 * Immutable repository snapshot: a disposable checkout pinned at an exact
 * commit SHA (blueprint `04` §3). The checkout is removed by `dispose()`.
 */
export interface RepositorySnapshot {
  snapshotId: string;
  repositoryId: string;
  url: string;
  commitSha: string;
  /** Absolute path of the pinned checkout. */
  path: string;
  acquiredAt: string;
  /** Object-store locator when the snapshot was served from/published to a store. */
  uri?: string;
  /** sha256 of the stored tarball, when object-store backed. */
  tarballSha256?: string;
  dispose(): Promise<void>;
}

export interface AcquireSnapshotOptions {
  /**
   * When set, snapshots are backed by object storage: a hit extracts a
   * `git archive` tarball of the pinned tree (no clone); a miss clones,
   * verifies HEAD, publishes the tarball, and returns the live checkout.
   */
  objectStore?: ObjectStore;
}

async function git(
  args: string[],
  cwd: string | undefined,
  timeoutMs: number,
): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

/**
 * Acquires a snapshot pinned at an exact commit SHA (blueprint `04` §3).
 *
 * Without an `objectStore` this clones `url` and checks out `commitSha`,
 * verifying HEAD byte-for-byte — the dev/small-repo path.
 *
 * With an `objectStore`, the pinned tree is stored once as a `git archive`
 * tarball at `snapshots/<repositoryId>/<commitSha>/tree.tar`. Cache hits
 * extract the tarball — no clone, no network — while misses clone, verify,
 * publish, and return the live checkout. Store-served snapshots carry `uri`
 * and `tarballSha256`; they contain no `.git` metadata, so integrity is
 * anchored by the content-pinned key rather than a HEAD re-check.
 */
export async function acquireSnapshot(
  request: SnapshotRequest,
  options: AcquireSnapshotOptions = {},
): Promise<RepositorySnapshot> {
  const { repositoryId, url, commitSha } = request;
  if (!repositoryId?.trim()) {
    throw new Error('repositoryId is required');
  }
  if (!url?.trim() || /\s/.test(url)) {
    throw new Error('a valid clone url is required');
  }
  if (!SHA_PATTERN.test(commitSha)) {
    throw new Error(`commitSha must be a 40- or 64-char hex SHA: ${commitSha}`);
  }
  const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const snapshotId = createId(ID_PREFIXES.snapshot);
  const owned = request.workDir === undefined;
  const baseDir =
    request.workDir ?? (await mkdtemp(join(tmpdir(), 'aitk-snap-')));
  const path = join(baseDir, snapshotId);
  // When we own the temp root, dispose removes it entirely; otherwise only
  // the snapshot directory is removed.
  const removePath = owned ? baseDir : path;

  const dispose = async () => {
    await rm(removePath, { recursive: true, force: true });
  };

  const store = options.objectStore;
  const tarballKey = snapshotTarballKey(repositoryId, commitSha);

  // Object-store hit: extract the pinned tarball, no clone required.
  if (store && (await store.exists(tarballKey))) {
    try {
      const object = await store.get(tarballKey);
      if (!object) throw new Error(`snapshot tarball vanished: ${tarballKey}`);
      await mkdir(path, { recursive: true });
      const tarPath = join(baseDir, `${snapshotId}.tar`);
      await writeFile(tarPath, object.body);
      try {
        await execFileAsync('tar', ['-xf', tarPath, '-C', path], {
          timeout: timeoutMs,
        });
      } finally {
        await rm(tarPath, { force: true });
      }
      return {
        snapshotId,
        repositoryId,
        url,
        commitSha,
        path,
        acquiredAt: new Date().toISOString(),
        tarballSha256: createHash('sha256').update(object.body).digest('hex'),
        dispose,
      };
    } catch (err) {
      await dispose();
      throw err;
    }
  }

  try {
    await mkdir(baseDir, { recursive: true });
    await git(['clone', '--quiet', url, path], undefined, timeoutMs);
    await git(
      ['-C', path, 'checkout', '--quiet', commitSha],
      undefined,
      timeoutMs,
    );
    const head = (
      await git(['-C', path, 'rev-parse', 'HEAD'], undefined, timeoutMs)
    ).trim();
    if (head !== commitSha) {
      throw new Error(
        `snapshot HEAD ${head} does not match requested commitSha ${commitSha}`,
      );
    }

    // Publish the pinned tree as a tarball for future cache hits. Failure
    // to publish is non-fatal — the live checkout is still valid.
    if (store) {
      try {
        const tarPath = join(baseDir, `${snapshotId}.tar`);
        await git(
          ['-C', path, 'archive', '--format=tar', '--output', tarPath, 'HEAD'],
          undefined,
          timeoutMs,
        );
        const tarball = await readFile(tarPath);
        await rm(tarPath, { force: true });
        const stored = await store.put({
          key: tarballKey,
          body: tarball,
          contentType: 'application/x-tar',
        });
        return {
          snapshotId,
          repositoryId,
          url,
          commitSha,
          path,
          acquiredAt: new Date().toISOString(),
          uri: stored.uri,
          tarballSha256: stored.sha256,
          dispose,
        };
      } catch {
        // fall through to the plain snapshot return
      }
    }
  } catch (err) {
    await dispose();
    throw err;
  }

  return {
    snapshotId,
    repositoryId,
    url,
    commitSha,
    path,
    acquiredAt: new Date().toISOString(),
    dispose,
  };
}
