import { readFile } from 'node:fs/promises';
import {
  createGitHubAppTokenProvider,
  createGitHubProvider,
  createLocalGitProvider,
  createPostgresReplayProtection,
  createPublisher,
  type GitProviderPort,
  type Publisher,
} from '@ai-toolkit/publisher';
import type { PublishPort } from '@ai-toolkit/control-plane';
import type { TaskSpec } from '@ai-toolkit/platform-contracts';

export interface PublisherComposition {
  publisher: PublishPort;
  repositoryPathFor: (task: TaskSpec) => string | undefined;
  /** Releases resources owned by the composition (e.g. the replay pool). */
  close?: () => Promise<void>;
}

interface EnvLike {
  [key: string]: string | undefined;
}

async function verificationPublicKeyPem(
  env: EnvLike,
): Promise<string | undefined> {
  const path = env.AITK_VERIFICATION_PUBLIC_KEY_PATH;
  if (path) return readFile(path, 'utf8');
  const inline = env.AITK_VERIFICATION_PUBLIC_KEY;
  if (inline) return inline.replace(/\\n/g, '\n');
  return undefined;
}

async function githubToken(
  env: EnvLike,
): Promise<string | (() => Promise<string>) | undefined> {
  if (env.GITHUB_TOKEN) return env.GITHUB_TOKEN;
  const appId = env.GITHUB_APP_ID;
  const keyPath = env.GITHUB_APP_PRIVATE_KEY_PATH;
  const installationId = env.GITHUB_APP_INSTALLATION_ID;
  if (appId && keyPath && installationId) {
    const privateKeyPem = await readFile(keyPath, 'utf8');
    return createGitHubAppTokenProvider({
      appId,
      privateKeyPem,
      installationId,
      apiBase: env.GITHUB_API_BASE,
    });
  }
  return undefined;
}

function githubRemoteUrl(env: EnvLike) {
  const template = env.GITHUB_REMOTE_URL_TEMPLATE;
  if (!template) return undefined;
  return (owner: string, name: string) =>
    template.split('{owner}').join(owner).split('{name}').join(name);
}

function providerFromEnv(
  env: EnvLike,
  githubTokenValue: string | (() => Promise<string>) | undefined,
): GitProviderPort | undefined {
  const kind = env.AITK_GIT_PROVIDER ?? 'local';
  if (kind === 'github') {
    if (!githubTokenValue) return undefined;
    return createGitHubProvider({
      token: githubTokenValue,
      apiBase: env.GITHUB_API_BASE,
      remoteUrl: githubRemoteUrl(env),
    });
  }
  if (kind === 'local') {
    return createLocalGitProvider({ remoteName: env.AITK_GIT_REMOTE });
  }
  return undefined;
}

function repositoryPathFor(env: EnvLike) {
  let explicit: Record<string, string> | undefined;
  if (env.AITK_REPOSITORY_PATHS) {
    try {
      explicit = JSON.parse(env.AITK_REPOSITORY_PATHS) as Record<
        string,
        string
      >;
    } catch {
      explicit = undefined;
    }
  }
  const root = env.AITK_REPOSITORY_ROOT;
  return (task: TaskSpec): string | undefined => {
    const mapped = explicit?.[task.repository.repositoryId];
    if (mapped) return mapped;
    if (root) return `${root}/${task.repository.name}`;
    return undefined;
  };
}

/**
 * Composition root for authorized publication (blueprint `09`): wires the
 * publisher service behind the control plane's `PublishPort` from
 * environment configuration. Returns undefined when publication is not
 * configured — the API then reports `publication_unavailable` (503).
 *
 * Env:
 * - `AITK_VERIFICATION_PUBLIC_KEY_PATH` | `AITK_VERIFICATION_PUBLIC_KEY` (required)
 * - `AITK_GIT_PROVIDER` = `local` (default) | `github`
 * - `AITK_GIT_REMOTE` — remote name for the local provider
 * - `GITHUB_TOKEN`, or GitHub App: `GITHUB_APP_ID` +
 *   `GITHUB_APP_PRIVATE_KEY_PATH` + `GITHUB_APP_INSTALLATION_ID`
 * - `GITHUB_API_BASE`, `GITHUB_REMOTE_URL_TEMPLATE` (`{owner}`/`{name}`)
 * - `AITK_REPOSITORY_PATHS` (JSON repoId→path) | `AITK_REPOSITORY_ROOT`
 * - `DATABASE_URL` — durable replay protection when set (migration 0004)
 */
export async function createPublisherFromEnv(
  env: EnvLike = process.env,
): Promise<PublisherComposition | undefined> {
  const publicKeyPem = await verificationPublicKeyPem(env);
  if (!publicKeyPem) return undefined;

  const token =
    env.AITK_GIT_PROVIDER === 'github' ? await githubToken(env) : undefined;
  const provider = providerFromEnv(env, token);
  if (!provider) return undefined;

  const replayProtection = env.DATABASE_URL
    ? createPostgresReplayProtection({ connectionString: env.DATABASE_URL })
    : undefined;

  const publisher: Publisher = createPublisher({
    provider,
    verificationPublicKeyPem: publicKeyPem,
    replayProtection,
  });

  return {
    // Publisher.publish is structurally identical to PublishPort.publish.
    publisher,
    repositoryPathFor: repositoryPathFor(env),
    close: replayProtection ? () => replayProtection.close() : undefined,
  };
}
