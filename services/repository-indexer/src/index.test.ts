import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRepositoryIndexer } from './indexer';
import { acquireSnapshot } from './snapshot';
import { createFsObjectStore } from '@ai-toolkit/platform-object-store';

let root: string;
const dirs: string[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/** Creates a repo with two commits; returns path + sha of HEAD. */
function makeRepo(): { repo: string; sha: string } {
  const repo = mkdtempSync(join(tmpdir(), 'aitk-snap-src-'));
  dirs.push(repo);
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 't@t']);
  git(repo, ['config', 'user.name', 't']);
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'first']);
  writeFileSync(join(repo, 'b.txt'), 'two\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'second']);
  return { repo, sha: git(repo, ['rev-parse', 'HEAD']) };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'repo-indexer-'));
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'main.ts'), 'export function main() {}\n');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe('repository indexer', () => {
  it('indexes a local checkout bound to uncommitted revision', async () => {
    const indexer = createRepositoryIndexer();
    const result = await indexer.run({
      repositoryId: 'repo_x',
      rootPath: root,
    });
    expect(result.index.repositoryId).toBe('repo_x');
    expect(result.index.commitSha).toBe('uncommitted');
    expect(result.index.files.map(f => f.path)).toContain('src/main.ts');
    expect(result.artifact.kind).toBe('repo-index');
    expect(result.artifact.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.artifact.commitSha).toBe(result.index.commitSha);
  });

  it('persists the index blob to the configured object store', async () => {
    const storeRoot = mkdtempSync(join(tmpdir(), 'aitk-idx-store-'));
    dirs.push(storeRoot);
    const objectStore = createFsObjectStore({ root: storeRoot });
    const indexer = createRepositoryIndexer({ objectStore });
    const result = await indexer.run({
      repositoryId: 'repo_store',
      rootPath: root,
    });
    expect(result.artifact.uri).toBeDefined();
    expect(result.artifact.uri).toContain(
      `indexes/repo_store/${result.index.commitSha}/${result.artifact.contentSha256}.json`,
    );
    const stored = await objectStore.get(
      `indexes/repo_store/${result.index.commitSha}/${result.artifact.contentSha256}.json`,
    );
    expect(stored).toBeDefined();
    const parsed = JSON.parse(new TextDecoder().decode(stored!.body)) as {
      repositoryId: string;
    };
    expect(parsed.repositoryId).toBe('repo_store');
  });
});

describe('snapshot acquisition', () => {
  it('clones a repository and pins the checkout to the requested SHA', async () => {
    const { repo, sha } = makeRepo();
    const snapshot = await acquireSnapshot({
      repositoryId: 'repo_snap',
      url: repo,
      commitSha: sha,
    });
    try {
      expect(snapshot.commitSha).toBe(sha);
      expect(snapshot.snapshotId).toMatch(/^snap_/);
      expect(existsSync(join(snapshot.path, 'b.txt'))).toBe(true);
      expect(git(snapshot.path, ['rev-parse', 'HEAD'])).toBe(sha);
    } finally {
      await snapshot.dispose();
    }
    expect(existsSync(snapshot.path)).toBe(false);
  });

  it('rejects an unknown commit SHA and cleans up', async () => {
    const { repo } = makeRepo();
    await expect(
      acquireSnapshot({
        repositoryId: 'repo_snap',
        url: repo,
        commitSha: 'f'.repeat(40),
      }),
    ).rejects.toThrow();
  });

  it('rejects malformed SHAs and empty urls without touching git', async () => {
    await expect(
      acquireSnapshot({
        repositoryId: 'repo_snap',
        url: '/tmp/whatever',
        commitSha: 'not-a-sha',
      }),
    ).rejects.toThrow(/commitSha/);
    await expect(
      acquireSnapshot({
        repositoryId: 'repo_snap',
        url: '  ',
        commitSha: 'a'.repeat(40),
      }),
    ).rejects.toThrow(/url/);
  });

  it('publishes a tarball on miss and serves later acquires without cloning', async () => {
    const { repo, sha } = makeRepo();
    const storeRoot = mkdtempSync(join(tmpdir(), 'aitk-snap-store-'));
    dirs.push(storeRoot);
    const objectStore = createFsObjectStore({ root: storeRoot });
    const request = {
      repositoryId: 'repo_cached',
      url: repo,
      commitSha: sha,
    };

    // Miss: clones, verifies, publishes the tarball.
    const first = await acquireSnapshot(request, { objectStore });
    try {
      expect(first.uri).toBeDefined();
      expect(first.tarballSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(git(first.path, ['rev-parse', 'HEAD'])).toBe(sha);
    } finally {
      await first.dispose();
    }
    const key = `snapshots/repo_cached/${sha}/tree.tar`;
    expect(await objectStore.exists(key)).toBe(true);

    // Hit: extracts the tarball — no .git metadata, same tree.
    const second = await acquireSnapshot(request, { objectStore });
    try {
      expect(second.tarballSha256).toBe(first.tarballSha256);
      expect(existsSync(join(second.path, 'a.txt'))).toBe(true);
      expect(existsSync(join(second.path, 'b.txt'))).toBe(true);
      expect(existsSync(join(second.path, '.git'))).toBe(false);
    } finally {
      await second.dispose();
    }
  });

  it('indexRemote with an object store persists the snapshot tarball', async () => {
    const { repo, sha } = makeRepo();
    const storeRoot = mkdtempSync(join(tmpdir(), 'aitk-snap-store-'));
    dirs.push(storeRoot);
    const objectStore = createFsObjectStore({ root: storeRoot });
    const indexer = createRepositoryIndexer({ objectStore });
    const result = await indexer.indexRemote({
      repositoryId: 'repo_remote_store',
      url: repo,
      commitSha: sha,
    });
    expect(result.index.commitSha).toBe(sha);
    expect(
      await objectStore.exists(`snapshots/repo_remote_store/${sha}/tree.tar`),
    ).toBe(true);
  });

  it('indexRemote produces an index bound to the pinned SHA', async () => {
    const { repo, sha } = makeRepo();
    const indexer = createRepositoryIndexer();
    const result = await indexer.indexRemote({
      repositoryId: 'repo_remote',
      url: repo,
      commitSha: sha,
    });
    expect(result.index.commitSha).toBe(sha);
    expect(result.index.files.map(f => f.path)).toEqual(
      expect.arrayContaining(['a.txt', 'b.txt']),
    );
    expect(result.artifact.commitSha).toBe(sha);
    expect(result.snapshotId).toMatch(/^snap_/);
  });
});
