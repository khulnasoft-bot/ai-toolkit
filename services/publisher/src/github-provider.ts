import { execFile } from 'node:child_process';
import { createSign } from 'node:crypto';
import { promisify } from 'node:util';
import { createId } from '@ai-toolkit/platform-contracts';
import { createCandidateWorktree } from './candidate-worktree';
import type { DraftPr, GitProviderPort } from './types';

const execFileAsync = promisify(execFile);

export interface GitHubProviderOptions {
  /**
   * Auth token: a PAT/GitHub-App installation token string, or an async
   * provider (e.g. `createGitHubAppTokenProvider`) resolved per call so
   * short-lived installation tokens are refreshed.
   */
  token: string | (() => Promise<string>);
  /** GitHub REST API base. Defaults to https://api.github.com. */
  apiBase?: string;
  /**
   * Git remote URL for pushes. Defaults to
   * `https://github.com/<owner>/<name>.git`; override for GitHub Enterprise.
   */
  remoteUrl?: (owner: string, name: string) => string;
  /** Injectable for tests. */
  fetch?: typeof fetch;
}

interface GitHubPull {
  number: number;
  html_url: string;
}

async function githubFetch(
  fetchImpl: typeof fetch,
  apiBase: string,
  token: string,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  const res = await fetchImpl(`${apiBase}${path}`, {
    ...init,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-github-api-version': '2022-11-28',
      ...init?.headers,
    },
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(
      `github api ${init?.method ?? 'GET'} ${path} failed: ${res.status} ${detail.slice(0, 300)}`,
    );
  }
  return res;
}

/**
 * GitHub-backed GitProviderPort: applies the immutable candidate patch on top
 * of the pinned base SHA in a local worktree (same integrity checks as the
 * local provider), pushes the branch over HTTPS with the supplied token
 * (never force), then opens a draft PR via the REST API.
 *
 * `repository` on the port input supplies owner/name; `repositoryPath` must
 * be a local checkout of the same repository at a compatible history.
 */
export function createGitHubProvider(
  options: GitHubProviderOptions,
): GitProviderPort {
  const apiBase = options.apiBase ?? 'https://api.github.com';
  const fetchImpl = options.fetch ?? fetch;
  const remoteUrl =
    options.remoteUrl ??
    ((owner: string, name: string) =>
      `https://github.com/${owner}/${name}.git`);

  return {
    async createDraftPr(input) {
      const { repositoryPath, headBranch, baseBranch, baseSha } = input;
      const repository = input.repository;
      if (!repository || repository.provider !== 'github') {
        throw new Error(
          'github provider requires task.repository with provider "github"',
        );
      }
      const { owner, name } = repository;
      const token =
        typeof options.token === 'function'
          ? await options.token()
          : options.token;

      // The remote base must not have moved since verification.
      const branchRes = await githubFetch(
        fetchImpl,
        apiBase,
        token,
        `/repos/${owner}/${name}/branches/${encodeURIComponent(baseBranch)}`,
      );
      const branch = (await branchRes.json()) as { commit?: { sha?: string } };
      if (branch.commit?.sha && branch.commit.sha !== baseSha) {
        throw new Error(
          `remote base changed: ${baseBranch} is ${branch.commit.sha}, expected ${baseSha}`,
        );
      }

      const wt = await createCandidateWorktree({
        repositoryPath,
        headBranch,
        baseSha,
        patch: input.patch,
        expectedTreeSha: input.expectedTreeSha,
        title: input.title,
      });
      try {
        await wt.commit();
        // Push over HTTPS with token auth via extraheader — never force.
        const auth = Buffer.from(`x-access-token:${token}`).toString('base64');
        const url = remoteUrl(owner, name);
        await execFileAsync('git', [
          '-C',
          wt.path,
          '-c',
          `http.${url}.extraheader=AUTHORIZATION: basic ${auth}`,
          'push',
          url,
          `HEAD:refs/heads/${headBranch}`,
        ]);
      } finally {
        await wt.dispose();
      }

      const prRes = await githubFetch(
        fetchImpl,
        apiBase,
        token,
        `/repos/${owner}/${name}/pulls`,
        {
          method: 'POST',
          body: JSON.stringify({
            title: input.title,
            head: headBranch,
            base: baseBranch,
            body: input.body,
            draft: true,
          }),
        },
      );
      const pr = (await prRes.json()) as GitHubPull;
      return {
        prId: createId('pr'),
        number: pr.number,
        url: pr.html_url,
        headBranch,
        baseBranch,
        title: input.title,
        draft: true,
        createdAt: new Date().toISOString(),
      } satisfies DraftPr;
    },
  };
}

export interface GitHubAppTokenProviderOptions {
  appId: string;
  /** PEM-encoded RSA private key of the GitHub App. */
  privateKeyPem: string;
  installationId: string;
  apiBase?: string;
  fetch?: typeof fetch;
  now?: () => Date;
}

/**
 * Resolves short-lived GitHub App installation tokens: signs a 10-minute JWT
 * with the App private key, exchanges it at
 * `/app/installations/{id}/access_tokens`, and caches the token until 60s
 * before expiry. Pass the returned function as `token` to
 * `createGitHubProvider`.
 */
export function createGitHubAppTokenProvider(
  options: GitHubAppTokenProviderOptions,
): () => Promise<string> {
  const apiBase = options.apiBase ?? 'https://api.github.com';
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());
  let cached: { token: string; expiresAt: number } | undefined;

  const jwt = (): string => {
    const issuedAt = Math.floor(now().getTime() / 1000);
    const header = Buffer.from(
      JSON.stringify({ alg: 'RS256', typ: 'JWT' }),
    ).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        iat: issuedAt - 60,
        exp: issuedAt + 600,
        iss: options.appId,
      }),
    ).toString('base64url');
    const signature = createSign('RSA-SHA256')
      .update(`${header}.${payload}`)
      .sign(options.privateKeyPem, 'base64url');
    return `${header}.${payload}.${signature}`;
  };

  return async () => {
    if (cached && cached.expiresAt - 60_000 > now().getTime()) {
      return cached.token;
    }
    const res = await fetchImpl(
      `${apiBase}/app/installations/${options.installationId}/access_tokens`,
      {
        method: 'POST',
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${jwt()}`,
          'content-type': 'application/json',
          'x-github-api-version': '2022-11-28',
        },
      },
    );
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(
        `github app token exchange failed: ${res.status} ${detail.slice(0, 300)}`,
      );
    }
    const body = (await res.json()) as { token: string; expires_at: string };
    cached = {
      token: body.token,
      expiresAt: new Date(body.expires_at).getTime(),
    };
    return body.token;
  };
}
