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
  type ModelRequest,
} from '@ai-toolkit/platform-model-adapters';
import {
  createModelRouter,
  type ModelDescriptor,
} from '@ai-toolkit/platform-model-router';
import { createToolRegistry } from '@ai-toolkit/platform-tool-registry';
import { createGitWorktreeBackend } from '@ai-toolkit/platform-sandbox';
import { createInMemoryWorkflowEngine } from '@ai-toolkit/platform-workflow';
import { createVerificationService } from '@ai-toolkit/verification-service';
import type {
  AgentReviewRecord,
  AgentRunsRecord,
  PlanStepAgentInput,
} from '@ai-toolkit/platform-agent-planner';
import type { SubmitTaskRequest } from '@ai-toolkit/platform-contracts';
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
  const repo = mkdtempSync(join(tmpdir(), 'aitk-review-repo-'));
  dirs.push(repo);
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 't@t']);
  git(repo, ['config', 'user.name', 't']);
  writeFileSync(join(repo, 'hello.txt'), 'hello\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'init']);
  return { repo, sha: git(repo, ['rev-parse', 'HEAD']) };
}

const APPROVE = JSON.stringify({
  verdict: 'approve',
  summary: 'no issues found',
  findings: [],
});

/** Reviewer roles get a parseable disposition; everyone else gets prose. */
function isRoleCall(request: ModelRequest, role: string): boolean {
  return request.messages.some(
    m => m.role === 'system' && String(m.content).includes(`"${role}"`),
  );
}

function makeModel(): ModelPort & { calls: ModelRequest[] } {
  return createFakeModelPort({
    modelRef: 'fake:test-model',
    turns: [
      {
        match: () => true,
        response: req =>
          isRoleCall(req, 'security-reviewer') ||
          isRoleCall(req, 'independent-reviewer')
            ? { text: APPROVE, finishReason: 'stop' as const }
            : { text: 'step complete', finishReason: 'stop' as const },
      },
    ],
  });
}

async function runTask() {
  const model = makeModel();
  const workspacesDir = mkdtempSync(join(tmpdir(), 'aitk-review-ws-'));
  dirs.push(workspacesDir);
  const { repo, sha } = makeRepo();
  const controlPlane = createControlPlane({ store: createInMemoryTaskStore() });
  const worker = createWorkflowWorker({
    controlPlane,
    engine: createInMemoryWorkflowEngine(),
    models: { 'fake:test-model': model },
    router: createModelRouter([descriptor]),
    tools: createToolRegistry(),
    workspaceBackend: createGitWorktreeBackend({ workspacesDir }),
    repositoryPathFor: () => repo,
    verification: createVerificationService(),
  });
  const request: SubmitTaskRequest = {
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
  const { task } = await controlPlane.submitTask(request);
  const result = await worker.runTask(
    task.taskId,
    new AbortController().signal,
  );
  return { controlPlane, taskId: task.taskId, result, model };
}

describe('worker multi-agent evidence', () => {
  it('records agent-runs and agent-review artifacts bound to the candidate', async () => {
    const { controlPlane, taskId, result } = await runTask();
    expect(result.status).toBe('verified');

    const artifacts = await controlPlane.listArtifacts(taskId);
    const manifest = artifacts.find(a => a.kind === 'verification-manifest');
    const treeSha = (
      JSON.parse(manifest!.content!) as {
        repository: { candidateTreeSha: string };
      }
    ).repository.candidateTreeSha;

    const reviews = artifacts.filter(a => a.kind === 'agent-review');
    expect(reviews).toHaveLength(2);
    for (const r of reviews) {
      expect(r.metadata?.candidateTreeSha).toBe(treeSha);
      const record = JSON.parse(r.content!) as AgentReviewRecord;
      expect(record.disposition.verdict).toBe('approve');
      expect(record.agentRunId).toBeTruthy();
    }
    expect(
      reviews
        .map(r => (JSON.parse(r.content!) as AgentReviewRecord).role)
        .sort(),
    ).toEqual(['independent-reviewer', 'security-reviewer']);

    const runsArtifacts = artifacts.filter(a => a.kind === 'agent-runs');
    expect(runsArtifacts).toHaveLength(1);
    expect(runsArtifacts[0]!.metadata?.candidateTreeSha).toBe(treeSha);
    const runs = JSON.parse(runsArtifacts[0]!.content!) as AgentRunsRecord;
    // Heuristic plan: 7 steps, all completed.
    expect(runs.runs).toHaveLength(7);
    expect(runs.runs.every(r => r.status === 'completed')).toBe(true);
    // Writer and reviewer runs have distinct agent run ids.
    const writerIds = new Set(
      runs.runs
        .filter(r => r.kind === 'implement' || r.kind === 'test')
        .map(r => r.agentRunId),
    );
    for (const r of runs.runs.filter(r => r.kind === 'review')) {
      expect(writerIds.has(r.agentRunId)).toBe(false);
    }
  });

  it('feeds typed upstream outputs into downstream step inputs', async () => {
    const { model } = await runTask();
    const reviewCall = model.calls.find(req =>
      isRoleCall(req, 'independent-reviewer'),
    );
    expect(reviewCall).toBeTruthy();
    const userMsg = reviewCall!.messages.find(m => m.role === 'user');
    const input = JSON.parse(String(userMsg?.content)) as PlanStepAgentInput;
    expect(input.role).toBe('independent-reviewer');
    expect(input.upstream).toHaveLength(1);
    expect(input.upstream[0]).toMatchObject({
      stepId: 'step_test',
      kind: 'test',
      role: 'test-engineer',
      status: 'completed',
      output: 'step complete',
    });
  });
});
