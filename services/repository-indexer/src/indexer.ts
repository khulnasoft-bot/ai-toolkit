import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import {
  acquireSnapshot,
  type RepositorySnapshot,
  type SnapshotRequest,
} from './snapshot';
import {
  indexRepository,
  type IndexRepositoryOptions,
  type RepoIndex,
} from '@ai-toolkit/platform-repo-index';
import type { ObjectStore } from '@ai-toolkit/platform-object-store';
import { createId, ID_PREFIXES } from '@ai-toolkit/platform-contracts';

export interface IndexJobRequest {
  repositoryId: string;
  /** Local directory containing the repository checkout/snapshot. */
  rootPath: string;
  /**
   * Commit SHA to bind the index to. When omitted, resolved via
   * `git rev-parse HEAD`; falls back to 'uncommitted' for non-git dirs.
   */
  commitSha?: string;
  extraExcludes?: string[];
}

export interface IndexArtifactRef {
  artifactId: string;
  kind: 'repo-index';
  repositoryId: string;
  commitSha: string;
  rootHash: string;
  /** sha256 over the serialized index — integrity check for storage. */
  contentSha256: string;
  /** Object-store locator when an ObjectStore is configured. */
  uri?: string;
}

export interface IndexJobResult {
  index: RepoIndex;
  artifact: IndexArtifactRef;
}

export interface IndexRemoteJobRequest extends SnapshotRequest {
  extraExcludes?: string[];
}

export interface IndexRemoteJobResult extends IndexJobResult {
  snapshotId: string;
}

export interface RepositoryIndexer {
  resolveHead(rootPath: string): string | undefined;
  /** `git ls-remote` resolution for remote scan sources. */
  resolveRemoteHead(url: string, ref?: string): Promise<string | undefined>;
  run(job: IndexJobRequest): Promise<IndexJobResult>;
  /** Clone-at-SHA snapshot acquisition; caller owns `dispose()`. */
  acquire(request: SnapshotRequest): Promise<RepositorySnapshot>;
  /**
   * Acquire a pinned snapshot, index it, then dispose the checkout. The
   * returned index is bound to the requested commit SHA.
   */
  indexRemote(job: IndexRemoteJobRequest): Promise<IndexRemoteJobResult>;
}

const execFileAsync = promisify(execFile);

function resolveHead(rootPath: string): string | undefined {
  try {
    return execFileSync('git', ['-C', rootPath, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return undefined;
  }
}

/**
 * Resolves a remote ref (default `HEAD`) to a commit SHA via
 * `git ls-remote` — no clone required. Used by scan runners to pin
 * snapshots at the current head before indexing.
 */
export async function resolveRemoteHead(
  url: string,
  ref = 'HEAD',
): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['ls-remote', url, ref], {
      timeout: 60_000,
    });
    // ls-remote output: "<sha>\t<ref>" — take the first line's sha.
    const sha = stdout.trim().split(/\s+/)[0];
    return sha && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Indexing job runner. `run` indexes a local checkout directly;
 * `indexRemote` clones at a pinned SHA first (see `snapshot.ts`). When an
 * `objectStore` is configured, index payloads are persisted as
 * content-addressed blobs and the artifact ref carries the object URI.
 */
export interface RepositoryIndexerOptions {
  /**
   * When set, index payloads are persisted as content-addressed blobs
   * (`indexes/<repositoryId>/<commitSha>/<sha256>.json`), snapshot trees as
   * `git archive` tarballs (`snapshots/<repositoryId>/<commitSha>/tree.tar`,
   * served without cloning on cache hits), and artifact refs carry `uri`s.
   */
  objectStore?: ObjectStore;
}

export function createRepositoryIndexer(
  options: RepositoryIndexerOptions = {},
): RepositoryIndexer {
  return {
    resolveHead,
    resolveRemoteHead,

    async run(job) {
      const indexOptions: IndexRepositoryOptions = {
        repositoryId: job.repositoryId,
        commitSha: job.commitSha ?? resolveHead(job.rootPath) ?? 'uncommitted',
        extraExcludes: job.extraExcludes,
      };
      const index = await indexRepository(job.rootPath, indexOptions);
      const serialized = JSON.stringify(index);
      const { createHash } = await import('node:crypto');
      const contentSha256 = createHash('sha256')
        .update(serialized)
        .digest('hex');
      let uri: string | undefined;
      if (options.objectStore) {
        const stored = await options.objectStore.put({
          key: `indexes/${job.repositoryId}/${index.commitSha}/${contentSha256}.json`,
          body: serialized,
          contentType: 'application/json',
        });
        uri = stored.uri;
      }
      return {
        index,
        artifact: {
          artifactId: createId(ID_PREFIXES.artifact),
          kind: 'repo-index',
          repositoryId: job.repositoryId,
          commitSha: index.commitSha,
          rootHash: index.rootHash,
          contentSha256,
          uri,
        },
      };
    },

    acquire: request =>
      acquireSnapshot(request, { objectStore: options.objectStore }),

    async indexRemote(job) {
      const snapshot = await acquireSnapshot(job, {
        objectStore: options.objectStore,
      });
      try {
        const result = await this.run({
          repositoryId: job.repositoryId,
          rootPath: snapshot.path,
          commitSha: snapshot.commitSha,
          extraExcludes: job.extraExcludes,
        });
        return { ...result, snapshotId: snapshot.snapshotId };
      } finally {
        await snapshot.dispose();
      }
    },
  };
}
