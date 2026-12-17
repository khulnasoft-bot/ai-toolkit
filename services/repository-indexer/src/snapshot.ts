import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createId, ID_PREFIXES } from '@ai-toolkit/platform-contracts';

const execFileAsync = promisify(execFile);

const DEFAULT_TIMEOUT_MS = 300_000;
const SHA_PATTERN = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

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
  dispose(): Promise<void>;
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
 * Acquires a snapshot by cloning `url` and checking out the pinned `commitSha`.
 * The resulting HEAD is verified byte-for-byte against the requested SHA — a
 * mismatch or unresolvable revision fails closed and the partial checkout is
 * removed.
 *
 * This is the dev/small-repo path: it performs a full clone. Production
 * snapshot acquisition should add a mirror/cache layer and object-storage
 * backing behind the same request/response shape.
 */
export async function acquireSnapshot(
  request: SnapshotRequest,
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
