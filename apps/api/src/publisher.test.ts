import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { TaskSpec } from '@ai-toolkit/platform-contracts';
import { createPublisherFromEnv } from './publisher';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { force: true, recursive: true });
});

function keyFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'aitk-api-pub-'));
  dirs.push(dir);
  const { publicKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const path = join(dir, 'verifier.pub');
  writeFileSync(path, pem);
  return path;
}

const task = {
  taskId: 'task_1',
  repository: {
    repositoryId: 'repo_1',
    provider: 'github',
    owner: 'acme',
    name: 'svc',
    baseSha: 'a'.repeat(40),
  },
} as TaskSpec;

describe('createPublisherFromEnv', () => {
  it('returns undefined without a verification public key', async () => {
    expect(await createPublisherFromEnv({})).toBeUndefined();
  });

  it('wires the local provider and explicit repository paths', async () => {
    const keyPath = keyFixture();
    const composition = await createPublisherFromEnv({
      AITK_VERIFICATION_PUBLIC_KEY_PATH: keyPath,
      AITK_GIT_PROVIDER: 'local',
      AITK_REPOSITORY_PATHS: JSON.stringify({ repo_1: '/repos/svc' }),
    });
    expect(composition).toBeDefined();
    expect(composition!.repositoryPathFor(task)).toBe('/repos/svc');
    expect(
      composition!.repositoryPathFor({
        ...task,
        repository: { ...task.repository, repositoryId: 'repo_other' },
      } as TaskSpec),
    ).toBeUndefined();
  });

  it('resolves repository paths under AITK_REPOSITORY_ROOT by name', async () => {
    const keyPath = keyFixture();
    const composition = await createPublisherFromEnv({
      AITK_VERIFICATION_PUBLIC_KEY_PATH: keyPath,
      AITK_REPOSITORY_ROOT: '/var/repos',
    });
    expect(composition!.repositoryPathFor(task)).toBe('/var/repos/svc');
  });

  it('returns undefined for github provider without credentials', async () => {
    const keyPath = keyFixture();
    expect(
      await createPublisherFromEnv({
        AITK_VERIFICATION_PUBLIC_KEY_PATH: keyPath,
        AITK_GIT_PROVIDER: 'github',
      }),
    ).toBeUndefined();
  });

  it('wires the github provider with GITHUB_TOKEN', async () => {
    const keyPath = keyFixture();
    const composition = await createPublisherFromEnv({
      AITK_VERIFICATION_PUBLIC_KEY_PATH: keyPath,
      AITK_GIT_PROVIDER: 'github',
      GITHUB_TOKEN: 'ghs_x',
      AITK_REPOSITORY_ROOT: '/var/repos',
    });
    expect(composition).toBeDefined();
  });
});
