import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  createControlPlane,
  createInMemoryTaskStore,
} from '@ai-toolkit/control-plane';
import {
  createFakeModelPort,
  type ModelPort,
} from '@ai-toolkit/platform-model-adapters';
import {
  createModelRouter,
  type ModelDescriptor,
} from '@ai-toolkit/platform-model-router';
import { createToolRegistry } from '@ai-toolkit/platform-tool-registry';
import {
  createGitWorktreeBackend,
  type WorkspaceBackend,
} from '@ai-toolkit/platform-sandbox';
import type {
  TaskSpec,
  VerificationManifest,
} from '@ai-toolkit/platform-contracts';
import { createInMemoryWorkflowEngine } from '@ai-toolkit/platform-workflow';
import {
  createVerificationService,
  type VerificationService,
} from '@ai-toolkit/verification-service';
import {
  createWorkflowWorker,
  type WorkerCrashPoint,
  type WorkerDeps,
} from './index';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { force: true, recursive: true });
});

const descriptor: ModelDescriptor = {
  modelRef: 'fake:test-model',
  provider: 'fake',
  capabilities: {
    text: true,
    tools: true,
    vision: false,
    structuredOutput: false,
    streaming: false,
  },
  limits: { contextWindowTokens: 8000 },
  cost: {},
  qualityTier: 1,
  healthy: true,
};

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeRepo(): { repo: string; sha: string } {
  const repo = mkdtempSync(join(tmpdir(), 'aitk-repair-repo-'));
  dirs.push(repo);
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 't@t']);
  git(repo, ['config', 'user.name', 't']);
  writeFileSync(join(repo, 'hello.txt'), 'hello\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'init']);
  return { repo, sha: git(repo, ['rev-parse', 'HEAD']) };
}

/** Verification stub whose manifest always reports `failed` (no integrity
 *  failures) → the worker maps it to `needs_changes` and enters the bounded
 *  repair loop. */
const failingVerification: VerificationService = {
  async verify({ task, candidate }): Promise<VerificationManifest> {
    return {
      schemaVersion: '1.0',
      manifestId: `ver_stub_${task.taskId}_${candidate.treeSha.slice(0, 8)}`,
      taskId: task.taskId,
      repository: {
        provider: task.repository.provider,
        repositoryId: task.repository.repositoryId,
        baseSha: task.repository.baseSha,
        candidateCommitSha: candidate.treeSha,
        candidateTreeSha: candidate.treeSha,
      },
      candidate: {
        patchSha256: candidate.patchSha256,
        changedPaths: candidate.changedPaths,
        artifactId: candidate.artifactId,
      },
      checks: [
        {
          id: 'stub-check',
          status: 'failed',
          tool: 'stub',
          toolVersion: '1.0',
          exitCode: 1,
        },
      ],
      verification: {
        status: 'failed',
        verifiedAt: new Date().toISOString(),
        verifierIdentity: 'stub-verifier',
        policyVersion: 'stub-1',
      },
      signature: { algorithm: 'ed25519', keyId: 'stub', value: 'stub' },
      publication: {
        authorized: false,
        targetBranch: 'main',
        action: 'create_draft_pull_request',
      },
    };
  },
  publicKeyPem: () => 'stub',
};

function makeWorker(
  model: ModelPort,
  repoPath: string,
  extra: Partial<WorkerDeps> = {},
) {
  const controlPlane = createControlPlane({
    store: createInMemoryTaskStore(),
  });
  const workspacesDir = mkdtempSync(join(tmpdir(), 'aitk-repair-ws-'));
  dirs.push(workspacesDir);
  const worker = createWorkflowWorker({
    controlPlane,
    engine: createInMemoryWorkflowEngine(),
    models: { 'fake:test-model': model },
    router: createModelRouter([descriptor]),
    tools: createToolRegistry(),
    workspaceBackend: createGitWorktreeBackend({ workspacesDir }),
    repositoryPathFor: () => repoPath,
    verification: failingVerification,
    // Identical candidates each cycle would trip the no-progress bound
    // before the repair bound; keep repairs the limiting factor.
    maxNoProgressRepairs: 10,
    ...extra,
  });
  return { controlPlane, worker };
}

function requestFor(sha: string) {
  return {
    schemaVersion: '1.0' as const,
    projectId: 'proj_1',
    repository: {
      repositoryId: 'repo_1',
      provider: 'github',
      owner: 'o',
      name: 'r',
      baseSha: sha,
    },
    objective: 'add a greeting function',
    acceptanceCriteria: [
      { id: 'ac1', description: 'greeting exists', verification: 'unit_test' },
    ],
  };
}

/** Steps per plan execution under the heuristic planner (7-step DAG). */
const STEPS_PER_PLAN = 7;

function repairCycles(events: { payload: unknown }[]): number[] {
  return events
    .map(e => {
      const repair = (e.payload as { repair?: { cycle?: unknown } })?.repair;
      return typeof repair?.cycle === 'number' ? repair.cycle : undefined;
    })
    .filter((c): c is number => c !== undefined);
}

describe('worker repair-state durability', () => {
  it('restores repair counters so a resumed task cannot exceed the bound', async () => {
    const model = createFakeModelPort({
      modelRef: 'fake:test-model',
      defaultResponse: { text: 'step complete', finishReason: 'stop' },
    });
    const { repo, sha } = makeRepo();
    const { controlPlane, worker } = makeWorker(model, repo);

    const { task } = await controlPlane.submitTask(requestFor(sha));
    const first = await worker.runTask(
      task.taskId,
      new AbortController().signal,
    );
    // Initial execution + maxRepairCycles (2) repairs, all needs_changes.
    expect(first.status).toBe('needs_changes');
    expect(model.calls).toHaveLength(3 * STEPS_PER_PLAN);

    // Simulate a worker restart: a fresh worker on the same store resumes
    // the stranded `needs_changes` task.
    const workspacesDir = mkdtempSync(join(tmpdir(), 'aitk-repair-ws2-'));
    dirs.push(workspacesDir);
    const worker2 = createWorkflowWorker({
      controlPlane,
      engine: createInMemoryWorkflowEngine(),
      models: { 'fake:test-model': model },
      router: createModelRouter([descriptor]),
      tools: createToolRegistry(),
      workspaceBackend: createGitWorktreeBackend({ workspacesDir }),
      repositoryPathFor: () => repo,
      verification: failingVerification,
      maxNoProgressRepairs: 10,
    });
    const second = await worker2.runTask(
      task.taskId,
      new AbortController().signal,
    );
    expect(second.status).toBe('needs_changes');
    // The repair bound was restored: exactly one more plan execution
    // (re-plan + verify → bound already exhausted → stop), not two more
    // repairs. Without durable counters this would be 3 * STEPS_PER_PLAN.
    expect(model.calls).toHaveLength(4 * STEPS_PER_PLAN);

    const stored = await controlPlane.getTask(task.taskId);
    const cycles = repairCycles(stored!.events);
    expect(Math.max(...cycles)).toBe(2);
    expect(cycles).not.toContain(3);
  });

  it('invokes crashHook at deterministic points during a run', async () => {
    const model = createFakeModelPort({
      modelRef: 'fake:test-model',
      defaultResponse: { text: 'step complete', finishReason: 'stop' },
    });
    const { repo, sha } = makeRepo();
    const points: WorkerCrashPoint[] = [];
    const { controlPlane, worker } = makeWorker(model, repo, {
      verification: createVerificationService(),
      crashHook: point => {
        points.push(point);
      },
    });

    const { task } = await controlPlane.submitTask(requestFor(sha));
    const result = await worker.runTask(
      task.taskId,
      new AbortController().signal,
    );
    expect(result.status).toBe('verified');

    expect(points[0]).toBe('before_agent_run');
    expect(points.filter(p => p === 'before_agent_run')).toHaveLength(
      STEPS_PER_PLAN,
    );
    expect(points.filter(p => p === 'model_call').length).toBeGreaterThan(0);
    expect(points.filter(p => p === 'after_agent_run')).toHaveLength(
      STEPS_PER_PLAN,
    );
    // `before_verify` fires once, after the last agent run completed.
    expect(points).toContain('before_verify');
    expect(points.indexOf('before_verify')).toBeGreaterThan(
      points.lastIndexOf('after_agent_run'),
    );
  });
});
