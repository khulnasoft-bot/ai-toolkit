import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout.trim();
}

export interface CandidateWorktreeOptions {
  repositoryPath: string;
  headBranch: string;
  /** Pinned base commit; never a moved branch head. */
  baseSha: string;
  /** Unified diff applied on top of baseSha (may be empty). */
  patch: string;
  /** When set, the staged tree must equal this hash before committing. */
  expectedTreeSha?: string;
  /** Commit message used by `commit()`. */
  title: string;
}

export interface CandidateWorktree {
  /** Path of the detached worktree containing the staged candidate. */
  path: string;
  /** Commit the staged candidate on `headBranch`. */
  commit(): Promise<void>;
  /** Remove the worktree and its temporary directory. */
  dispose(): Promise<void>;
}

/**
 * Materializes the immutable candidate patch on top of the pinned `baseSha`
 * in a temporary git worktree of `repositoryPath`, verifies the staged tree
 * hash, and checks out `headBranch` ready for commit. Shared by the local
 * and GitHub git providers so both enforce identical candidate integrity.
 */
export async function createCandidateWorktree(
  options: CandidateWorktreeOptions,
): Promise<CandidateWorktree> {
  const { repositoryPath, headBranch, baseSha, patch, expectedTreeSha, title } =
    options;
  const workDir = await mkdtemp(join(tmpdir(), 'aitk-candidate-'));
  const wt = join(workDir, 'wt');
  let disposed = false;

  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    await git(repositoryPath, ['worktree', 'remove', '--force', wt]).catch(
      () => undefined,
    );
    await rm(workDir, { force: true, recursive: true });
  };

  try {
    // Materialize at the pinned commit, never a moved branch head.
    await git(repositoryPath, ['worktree', 'add', '--detach', wt, baseSha]);
    if (patch) {
      const patchFile = join(workDir, 'candidate.patch');
      await writeFile(patchFile, patch);
      // --index stages the patch atomically so the index and working
      // tree both reflect the candidate before write-tree/commit.
      await git(wt, ['apply', '--index', '--whitespace=nowarn', patchFile]);
    }
    await git(wt, ['add', '-A']);
    // Defense in depth: the staged tree must equal the verified candidate.
    if (expectedTreeSha) {
      const treeSha = await git(wt, ['write-tree']);
      if (treeSha !== expectedTreeSha) {
        throw new Error(
          `candidate tree mismatch: expected ${expectedTreeSha}, got ${treeSha}`,
        );
      }
    }
    await git(wt, ['checkout', '-b', headBranch]);
  } catch (err) {
    await dispose();
    throw err;
  }

  return {
    path: wt,
    async commit() {
      await git(wt, [
        '-c',
        'user.email=publisher@aitk.local',
        '-c',
        'user.name=aitk-publisher',
        'commit',
        '-qm',
        title,
      ]);
    },
    dispose,
  };
}
