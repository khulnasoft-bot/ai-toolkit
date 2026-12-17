import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createGitWorktreeBackend } from '@ai-toolkit/platform-sandbox';
import { createVerificationService } from '@ai-toolkit/verification-service';
import type {
  TaskSpec,
  VerificationManifest,
} from '@ai-toolkit/platform-contracts';
import {
  createGitHubAppTokenProvider,
  createGitHubProvider,
  createPublisher,
  type PublicationApproval,
} from './index';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { force: true, recursive: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

interface Fixture {
  repo: string;
  remote: string;
  task: TaskSpec;
  manifest: VerificationManifest;
  svc: ReturnType<typeof createVerificationService>;
  patch: string;
  sha: string;
}

async function fixture(): Promise<Fixture> {
  const base = mkdtempSync(join(tmpdir(), 'aitk-gh-'));
  dirs.push(base);
  const remote = join(base, 'remote.git');
  const repo = join(base, 'repo');
  execFileSync('git', ['init', '--bare', '-q', remote]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git(repo, ['config', 'user.email', 't@t']);
  git(repo, ['config', 'user.name', 't']);
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'init']);
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['push', '-q', 'origin', 'main']);
  const sha = git(repo, ['rev-parse', 'HEAD']);

  const wsDir = mkdtempSync(join(tmpdir(), 'aitk-gh-ws-'));
  dirs.push(wsDir);
  const ws = await createGitWorktreeBackend({ workspacesDir: wsDir }).create({
    workspaceId: 'task_gh1',
    repositoryPath: repo,
    baseSha: sha,
  });
  await ws.writeFile('a.txt', 'a2\n');
  const identity = await ws.candidateIdentity();

  const task: TaskSpec = {
    schemaVersion: '1.0',
    taskId: 'task_gh1',
    projectId: 'proj_1',
    repository: {
      repositoryId: 'repo_gh',
      provider: 'github',
      owner: 'acme',
      name: 'svc',
      baseSha: sha,
      targetBranch: 'main',
    },
    objective: 'update a.txt',
    acceptanceCriteria: [
      { id: 'ac1', description: 'a.txt says a2', verification: 'unit_test' },
    ],
    approvalPolicy: { mode: 'manual', publicationRequiresApproval: true },
    status: 'verified',
    version: 9,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const svc = createVerificationService({ verifierIdentity: 'test-verifier' });
  const manifest = await svc.verify({
    task,
    workspace: ws,
    candidate: {
      patchSha256: identity.patchSha256,
      treeSha: identity.treeSha,
      changedPaths: identity.changedPaths,
      artifactId: 'art_1',
    },
  });
  return { repo, remote, task, manifest, svc, patch: identity.patch, sha };
}

function approvalFor(manifest: VerificationManifest): PublicationApproval {
  return {
    approvalId: 'appr_gh1',
    grantedBy: 'reviewer@khulnasoft',
    grantedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    nonce: 'nonce-1',
    candidateTreeSha: manifest.repository.candidateTreeSha,
    repositoryId: manifest.repository.repositoryId,
    baseSha: manifest.repository.baseSha,
    targetBranch: manifest.publication.targetBranch,
  };
}

/** fetch mock: branch lookup returns baseSha; PR creation returns pr 7. */
function mockGitHubFetch(calls: { url: string; method: string }[]) {
  return (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, method: init?.method ?? 'GET' });
    if (u.includes('/branches/')) {
      return new Response(JSON.stringify({ commit: { sha: BASE_SHA } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.endsWith('/pulls') && init?.method === 'POST') {
      return new Response(
        JSON.stringify({
          number: 7,
          html_url: 'https://github.com/acme/svc/pull/7',
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

let BASE_SHA = '';

describe('github provider', () => {
  it('publishes a draft PR through the GitHub REST API', async () => {
    const { repo, remote, task, manifest, svc, patch, sha } = await fixture();
    BASE_SHA = sha;
    const calls: { url: string; method: string }[] = [];
    const provider = createGitHubProvider({
      token: 'ghs_test_token',
      fetch: mockGitHubFetch(calls),
      remoteUrl: () => remote,
    });
    const publisher = createPublisher({
      provider,
      verificationPublicKeyPem: svc.publicKeyPem(),
    });

    const result = await publisher.publish({
      task,
      manifest,
      repositoryPath: repo,
      candidatePatch: patch,
      approval: approvalFor(manifest),
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.pr.draft).toBe(true);
      expect(result.pr.number).toBe(7);
      expect(result.pr.url).toBe('https://github.com/acme/svc/pull/7');
    }
    // API calls hit the right endpoints with auth.
    expect(calls.map(c => `${c.method} ${c.url}`)).toEqual([
      'GET https://api.github.com/repos/acme/svc/branches/main',
      'POST https://api.github.com/repos/acme/svc/pulls',
    ]);
    // Branch actually pushed to the remote.
    const refs = git(remote, [
      'for-each-ref',
      '--format=%(refname)',
      'refs/heads/',
    ]);
    expect(refs).toContain('refs/heads/aitk/task_gh1');
  });

  it('rejects when the remote base branch has moved', async () => {
    const { repo, task, manifest, svc, patch } = await fixture();
    BASE_SHA = 'f'.repeat(40); // API reports a different base sha
    const provider = createGitHubProvider({
      token: 'ghs_test_token',
      fetch: mockGitHubFetch([]),
      remoteUrl: () => '/nonexistent',
    });
    const publisher = createPublisher({
      provider,
      verificationPublicKeyPem: svc.publicKeyPem(),
    });
    const result = await publisher.publish({
      task,
      manifest,
      repositoryPath: repo,
      candidatePatch: patch,
      approval: approvalFor(manifest),
    });
    expect(result).toMatchObject({ ok: false, reason: 'provider_error' });
    if (!result.ok) {
      expect(result.detail).toContain('remote base changed');
    }
  });

  it('requires github repository coordinates', async () => {
    const { repo, task, manifest, svc, patch } = await fixture();
    const provider = createGitHubProvider({
      token: 't',
      fetch: mockGitHubFetch([]),
    });
    const publisher = createPublisher({
      provider,
      verificationPublicKeyPem: svc.publicKeyPem(),
    });
    const result = await publisher.publish({
      task: { ...task, repository: { ...task.repository, provider: 'gitlab' } },
      manifest,
      repositoryPath: repo,
      candidatePatch: patch,
      approval: approvalFor(manifest),
    });
    expect(result).toMatchObject({ ok: false, reason: 'provider_error' });
  });
});

describe('github app token provider', () => {
  it('exchanges a signed JWT for an installation token and caches it', async () => {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const calls: { url: string; auth?: string }[] = [];
    let tokenCalls = 0;
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      calls.push({
        url: String(url),
        auth: (init?.headers as Record<string, string>)?.authorization,
      });
      tokenCalls += 1;
      return new Response(
        JSON.stringify({
          token: 'ghs_installation_token',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const tokenProvider = createGitHubAppTokenProvider({
      appId: '12345',
      privateKeyPem: privateKey,
      installationId: '67890',
      fetch: fetchImpl,
    });

    const t1 = await tokenProvider();
    const t2 = await tokenProvider();
    expect(t1).toBe('ghs_installation_token');
    expect(t2).toBe(t1);
    expect(tokenCalls).toBe(1); // cached
    expect(calls[0].url).toBe(
      'https://api.github.com/app/installations/67890/access_tokens',
    );
    expect(calls[0].auth).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    // JWT payload carries the app id.
    const jwt = calls[0].auth!.slice('Bearer '.length);
    const payload = JSON.parse(
      Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'),
    ) as { iss: string; exp: number };
    expect(payload.iss).toBe('12345');
  });
});
