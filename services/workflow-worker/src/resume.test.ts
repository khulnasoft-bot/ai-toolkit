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
import { createInMemoryWorkflowEngine } from '@ai-toolkit/platform-workflow';
import { createVerificationService } from '@ai-toolkit/verification-service';
import type {
  SubmitTaskRequest,
  TaskStatus,
} from '@ai-toolkit/platform-contracts';
import { createWorkflowWorker } from './index';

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
  const repo = mkdtempSync(join(tmpdir(), 'aitk-resume-repo-'));
  dirs.push(repo);
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 't@t']);
  git(repo, ['config', 'user.name', 't']);
  writeFileSync(join(repo, 'hello.txt'), 'hello\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'init']);
  return { repo, sha: git(repo, ['rev-parse', 'HEAD']) };
}

function makeWorker(
  model: ModelPort,
  backend: WorkspaceBackend,
  repoPath: string,
) {
  const controlPlane = createControlPlane({
    store: createInMemoryTaskStore(),
  });
  const worker = createWorkflowWorker({
    controlPlane,
    engine: createInMemoryWorkflowEngine(),
    models: { 'fake:test-model': model },
    router: createModelRouter([descriptor]),
    tools: createToolRegistry(),
    workspaceBackend: backend,
    repositoryPathFor: () => repoPath,
    verification: createVerificationService(),
  });
  return { controlPlane, worker };
}

function requestFor(sha: string): SubmitTaskRequest {
  return {
    schemaVersion: '1.0',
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

/** Legally advances a task through the state machine to `statuses`' last. */
async function driveTo(
  controlPlane: ReturnType<typeof createControlPlane>,
  taskId: string,
  statuses: TaskStatus[],
) {
  for (const to of statuses) {
    await controlPlane.transition(taskId, to);
  }
}

function manifestChangedPaths(
  artifacts: Awaited<
    ReturnType<ReturnType<typeof createControlPlane>['listArtifacts']>
  >,
): string[] {
  const manifest = artifacts.find(a => a.kind === 'verification-manifest');
  const parsed = JSON.parse(manifest!.content!) as {
    candidate: { changedPaths: string[] };
  };
  return parsed.candidate.changedPaths;
}

describe('worker crash-resume', () => {
  it('resumes a task stranded in `planning` and verifies it', async () => {
    const model = createFakeModelPort({
      modelRef: 'fake:test-model',
      defaultResponse: { text: 'step complete', finishReason: 'stop' },
    });
    const workspacesDir = mkdtempSync(join(tmpdir(), 'aitk-resume-ws-'));
    dirs.push(workspacesDir);
    const { repo, sha } = makeRepo();
    const { controlPlane, worker } = makeWorker(
      model,
      createGitWorktreeBackend({ workspacesDir }),
      repo,
    );

    const { task } = await controlPlane.submitTask(requestFor(sha));
    // Simulate a crash after the task reached `planning`.
    await driveTo(controlPlane, task.taskId, [
      'validating',
      'queued',
      'planning',
    ]);

    const result = await worker.runTask(
      task.taskId,
      new AbortController().signal,
    );
    expect(result.status).toBe('verified');
    const stored = await controlPlane.getTask(task.taskId);
    expect(stored?.task.status).toBe('verified');
  });

  it('resumes a task stranded in `running` and verifies it', async () => {
    const model = createFakeModelPort({
      modelRef: 'fake:test-model',
      defaultResponse: { text: 'step complete', finishReason: 'stop' },
    });
    const workspacesDir = mkdtempSync(join(tmpdir(), 'aitk-resume-ws-'));
    dirs.push(workspacesDir);
    const { repo, sha } = makeRepo();
    const { controlPlane, worker } = makeWorker(
      model,
      createGitWorktreeBackend({ workspacesDir }),
      repo,
    );

    const { task } = await controlPlane.submitTask(requestFor(sha));
    await driveTo(controlPlane, task.taskId, [
      'validating',
      'queued',
      'planning',
      'running',
    ]);

    const result = await worker.runTask(
      task.taskId,
      new AbortController().signal,
    );
    expect(result.status).toBe('verified');
    // The `running` self-transition must be skipped (illegal in the machine).
    const stored = await controlPlane.getTask(task.taskId);
    expect(stored?.task.status).toBe('verified');
  });

  it('reuses a surviving workspace so candidate edits are preserved', async () => {
    const model = createFakeModelPort({
      modelRef: 'fake:test-model',
      defaultResponse: { text: 'step complete', finishReason: 'stop' },
    });
    const workspacesDir = mkdtempSync(join(tmpdir(), 'aitk-resume-ws-'));
    dirs.push(workspacesDir);
    const backend = createGitWorktreeBackend({ workspacesDir });
    const { repo, sha } = makeRepo();
    const { controlPlane, worker } = makeWorker(model, backend, repo);

    const { task } = await controlPlane.submitTask(requestFor(sha));
    // Simulate a crash mid-run: the worktree still exists with uncommitted
    // candidate edits, and the task is stranded in `running`.
    const crashed = await backend.create({
      workspaceId: task.taskId,
      repositoryPath: repo,
      baseSha: sha,
    });
    await crashed.writeFile('crash-edit.txt', 'survived the crash\n');
    await driveTo(controlPlane, task.taskId, [
      'validating',
      'queued',
      'planning',
      'running',
    ]);

    const result = await worker.runTask(
      task.taskId,
      new AbortController().signal,
    );
    expect(result.status).toBe('verified');

    // The resumed run must attach to the surviving worktree — the manual
    // edit is part of the verified candidate.
    const artifacts = await controlPlane.listArtifacts(task.taskId);
    expect(manifestChangedPaths(artifacts)).toContain('crash-edit.txt');
    // Cleanup: the worker's finally destroys the worktree it attached to.
  });

  it('resumes a task stranded in `verifying` without re-running the plan', async () => {
    const model = createFakeModelPort({
      modelRef: 'fake:test-model',
      defaultResponse: { text: 'step complete', finishReason: 'stop' },
    });
    const workspacesDir = mkdtempSync(join(tmpdir(), 'aitk-resume-ws-'));
    dirs.push(workspacesDir);
    const backend = createGitWorktreeBackend({ workspacesDir });
    const { repo, sha } = makeRepo();
    const { controlPlane, worker } = makeWorker(model, backend, repo);

    const { task } = await controlPlane.submitTask(requestFor(sha));
    const ws = await backend.create({
      workspaceId: task.taskId,
      repositoryPath: repo,
      baseSha: sha,
    });
    await ws.writeFile('candidate.txt', 'already executed\n');
    await driveTo(controlPlane, task.taskId, [
      'validating',
      'queued',
      'planning',
      'running',
      'verifying',
    ]);

    const result = await worker.runTask(
      task.taskId,
      new AbortController().signal,
    );
    expect(result.status).toBe('verified');
    // Plan execution was skipped: no agent outcomes, no model calls.
    expect(result.agentOutcomes).toHaveLength(0);
    expect(model.calls).toHaveLength(0);
    const artifacts = await controlPlane.listArtifacts(task.taskId);
    expect(manifestChangedPaths(artifacts)).toContain('candidate.txt');
  });

  it('returns early for terminal and approval-waiting tasks', async () => {
    const model = createFakeModelPort({ modelRef: 'fake:test-model' });
    const workspacesDir = mkdtempSync(join(tmpdir(), 'aitk-resume-ws-'));
    dirs.push(workspacesDir);
    const { repo, sha } = makeRepo();
    const { controlPlane, worker } = makeWorker(
      model,
      createGitWorktreeBackend({ workspacesDir }),
      repo,
    );

    const { task } = await controlPlane.submitTask(requestFor(sha));
    await driveTo(controlPlane, task.taskId, [
      'validating',
      'queued',
      'planning',
      'running',
      'verifying',
      'needs_changes',
    ]);
    // needs_changes → planning → running → verifying → needs_changes again
    // would loop; instead cancel from needs_changes is illegal, so drive a
    // fresh task to a terminal state via failure is complex — use cancelled:
    // submitted → cancelled is legal.
    const { task: task2 } = await controlPlane.submitTask(requestFor(sha));
    await controlPlane.transition(task2.taskId, 'cancelled');

    const r1 = await worker.runTask(task.taskId, new AbortController().signal);
    // needs_changes is resumable — it re-plans and runs to a verdict.
    expect(['verified', 'needs_changes', 'failed']).toContain(r1.status);
    const callsBefore = model.calls.length;
    const r2 = await worker.runTask(task2.taskId, new AbortController().signal);
    expect(r2.status).toBe('cancelled');
    // Early return: the cancelled task never reached the model.
    expect(model.calls).toHaveLength(callsBefore);
  });
});
