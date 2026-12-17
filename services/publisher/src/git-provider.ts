import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createId } from '@ai-toolkit/platform-contracts';
import { createCandidateWorktree } from './candidate-worktree';
import type { DraftPr, GitProviderPort } from './types';

const execFileAsync = promisify(execFile);

async function gitRaw(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout;
}

/**
 * Local/dev GitProviderPort: materializes the candidate patch on top of the
 * pinned `baseSha` in a temporary worktree of `repositoryPath`, verifies the
 * staged tree hash, confirms the remote base branch still points at the
 * pinned base, commits, and pushes to `remoteName` (default 'origin')
 * without force. It records a draft-PR object locally — it does NOT create a
 * real remote pull request. Production uses `createGitHubProvider` behind
 * the same port.
 */
export function createLocalGitProvider(
  options: { remoteName?: string } = {},
): GitProviderPort {
  const remote = options.remoteName ?? 'origin';
  return {
    async createDraftPr({
      repositoryPath,
      headBranch,
      baseBranch,
      baseSha,
      expectedTreeSha,
      title,
      body,
      patch,
    }) {
      const wt = await createCandidateWorktree({
        repositoryPath,
        headBranch,
        baseSha,
        patch,
        expectedTreeSha,
        title,
      });
      try {
        // The remote base must not have moved since verification.
        const lsRemote = await gitRaw(repositoryPath, [
          'ls-remote',
          remote,
          `refs/heads/${baseBranch}`,
        ]);
        const remoteBaseSha = lsRemote.split(/\s+/)[0];
        if (remoteBaseSha && remoteBaseSha !== baseSha) {
          throw new Error(
            `remote base changed: ${baseBranch} is ${remoteBaseSha}, expected ${baseSha}`,
          );
        }
        await wt.commit();
        // Plain push — never force.
        await execFileAsync('git', [
          '-C',
          wt.path,
          'push',
          remote,
          `${headBranch}:${headBranch}`,
        ]);
        return {
          prId: createId('pr'),
          headBranch,
          baseBranch,
          title,
          draft: true,
          createdAt: new Date().toISOString(),
        } satisfies DraftPr;
      } finally {
        await wt.dispose();
      }
    },
  };
}
