import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import {
  createControlPlane,
  createInMemoryTaskStore,
} from '@ai-toolkit/control-plane';
import { createFakeModelPort } from '@ai-toolkit/platform-model-adapters';
import {
  createModelRouter,
  type ModelDescriptor,
} from '@ai-toolkit/platform-model-router';
import { createToolRegistry } from '@ai-toolkit/platform-tool-registry';
import { createGitWorktreeBackend } from '@ai-toolkit/platform-sandbox';
import { createInMemoryWorkflowEngine } from '@ai-toolkit/platform-workflow';
import { createVerificationService } from '@ai-toolkit/verification-service';
import type { SubmitTaskRequest } from '@ai-toolkit/platform-contracts';
import { createWorkflowWorker, createDurableWorkerStack } from './index';

const DATABASE_URL = process.env.DATABASE_URL;
const describePg = DATABASE_URL ? describe : describe.skip;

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

const request: SubmitTaskRequest = {
  schemaVersion: '1.0',
  projectId: 'proj_1',
  repository: {
    repositoryId: 'repo_1',
    provider: 'github',
    owner: 'o',
    name: 'r',
    baseSha: '',
  },
  objective: 'add a greeting function',
  acceptanceCriteria: [
    { id: 'ac1', description: 'greeting exists', verification: 'unit_test' },
  ],
};

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeRepo(): { repo: string; sha: string } {
  const repo = mkdtempSync(join(tmpdir(), 'aitk-dworker-repo-'));
  dirs.push(repo);
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 't@t']);
  git(repo, ['config', 'user.name', 't']);
  writeFileSync(join(repo, 'hello.txt'), 'hello\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'init']);
  return { repo, sha: git(repo, ['rev-parse', 'HEAD']) };
}

const pool = DATABASE_URL ? new Pool({ connectionString: DATABASE_URL }) : null;
let orgId = '';
let projectId = '';

describePg('workflow worker on the durable engine', () => {
  beforeAll(async () => {
    orgId = `org_dw_${Date.now()}`;
    projectId = `proj_dw_${Date.now()}`;
    await pool!.query(
      `insert into organizations (id, name) values ($1, 'dw')`,
      [orgId],
    );
    await pool!.query(
      `insert into projects (id, organization_id, name) values ($1, $2, 'dw')`,
      [projectId, orgId],
    );
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('drives a task to verified with a pinned manifest and memoized agent runs', async () => {
    const controlPlane = createControlPlane({
      store: createInMemoryTaskStore(),
    });
    const { repo, sha } = makeRepo();
    const model = createFakeModelPort({
      modelRef: 'fake:test-model',
      defaultResponse: { text: 'step complete', finishReason: 'stop' },
    });

    const stack = createDurableWorkerStack({
      connectionString: DATABASE_URL!,
    });
    const { durableEngine, planLevelExecutor, agentRunMemo } = stack;

    const worker = createWorkflowWorker({
      controlPlane,
      engine: createInMemoryWorkflowEngine(),
      durableEngine,
      planLevelExecutor,
      agentRunMemo,
      models: { 'fake:test-model': model },
      router: createModelRouter([descriptor]),
      tools: createToolRegistry(),
      workspaceBackend: createGitWorktreeBackend({
        workspacesDir: mkdtempSync(join(tmpdir(), 'aitk-dworker-ws-')),
      }),
      repositoryPathFor: () => repo,
      verification: createVerificationService(),
    });

    try {
      const req: SubmitTaskRequest = {
        ...request,
        repository: { ...request.repository, baseSha: sha },
      };
      const { task } = await controlPlane.submitTask(req);
      // task_runs.task_id FKs to the pg tasks table — mirror the row.
      await pool!.query(
        `insert into tasks (id, project_id, status, spec) values ($1, $2, 'running', '{}'::jsonb)`,
        [task.taskId, projectId],
      );

      const result = await worker.runTask(
        task.taskId,
        new AbortController().signal,
      );
      expect(result.status).toBe('verified');
      expect(result.manifestId).toBeTruthy();

      // The durable run row pins the manifest and completed.
      const runs = await pool!.query(
        `select id, status, manifest_json, output_json from task_runs where task_id = $1`,
        [task.taskId],
      );
      expect(runs.rows).toHaveLength(1);
      expect(runs.rows[0].status).toBe('completed');
      expect(runs.rows[0].manifest_json.workflowId).toBe('task_execution_v1');

      // One task_steps row per plan level, all completed.
      const steps = await pool!.query(
        `select s.status from task_steps s
         join task_runs r on r.id = s.task_run_id
         where r.task_id = $1`,
        [task.taskId],
      );
      expect(steps.rows.length).toBeGreaterThan(0);
      expect(steps.rows.every(r => r.status === 'completed')).toBe(true);

      // Every agent assignment was memoized under agent_runs.idempotency_key.
      // Keys are stable across runs: `${taskId}:${planId}:level_i:stepId`.
      const memoRuns = await pool!.query(
        `select idempotency_key from agent_runs
         where idempotency_key like $1`,
        [`${task.taskId}:%`],
      );
      expect(memoRuns.rows.length).toBe(result.agentOutcomes.length);
    } finally {
      await stack.close();
    }
  });
});
