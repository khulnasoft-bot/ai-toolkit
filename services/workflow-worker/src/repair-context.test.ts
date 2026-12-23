import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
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
import type { VerificationService } from '@ai-toolkit/verification-service';
import type { AgentRuntime } from '@ai-toolkit/platform-agent-runtime';
import type { AgentAssignment } from '@ai-toolkit/platform-contracts';
import type {
  PlanContext,
  PlanGraph,
} from '@ai-toolkit/platform-agent-planner';
import type {
  SubmitTaskRequest,
  TaskSpec,
  VerificationManifest,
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
  const repo = mkdtempSync(join(tmpdir(), 'aitk-repairctx-repo-'));
  dirs.push(repo);
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 't@t']);
  git(repo, ['config', 'user.name', 't']);
  writeFileSync(join(repo, 'hello.txt'), 'hello\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'init']);
  return { repo, sha: git(repo, ['rev-parse', 'HEAD']) };
}

function manifest(
  taskId: string,
  status: 'verified' | 'failed',
): VerificationManifest {
  return {
    schemaVersion: '1.0',
    manifestId: `ver_${status}`,
    taskId,
    repository: {
      provider: 'github',
      repositoryId: 'repo_1',
      baseSha: 'a'.repeat(40),
      candidateCommitSha: '',
      candidateTreeSha: 'b'.repeat(40),
    },
    candidate: {
      patchSha256: 'c'.repeat(64),
      changedPaths: ['src/x.ts'],
      artifactId: 'art_patch',
    },
    checks:
      status === 'verified'
        ? []
        : [
            {
              id: 'unit-tests',
              status: 'failed',
              tool: 'vitest',
              toolVersion: '1.0',
            },
          ],
    verification: {
      status,
      verifiedAt: new Date().toISOString(),
      verifierIdentity: 'verification-service',
      policyVersion: 'p1',
    },
    signature: { algorithm: 'ed25519', keyId: 'k1', value: 'sig' },
    publication: {
      authorized: false,
      targetBranch: 'main',
      action: 'create_draft_pull_request',
    },
  };
}

function plan(task: TaskSpec): PlanGraph {
  return {
    schemaVersion: '1.0',
    planId: `plan_${Math.random().toString(36).slice(2, 8)}`,
    taskId: task.taskId,
    baseSha: task.repository.baseSha,
    createdAt: new Date().toISOString(),
    steps: [
      {
        stepId: 's_impl',
        kind: 'implement',
        role: 'implementer',
        title: 'implement',
        instructions: 'do it',
        allowedCapabilities: [],
        dependsOn: [],
      },
      {
        stepId: 's_rev',
        kind: 'review',
        role: 'independent-reviewer',
        title: 'review',
        instructions: 'review',
        allowedCapabilities: [],
        dependsOn: ['s_impl'],
      },
    ],
  };
}

describe('worker repair-cycle PlanContext', () => {
  it('feeds failed checks and reviewer findings into the replan', async () => {
    const { repo, sha } = makeRepo();
    const workspacesDir = mkdtempSync(join(tmpdir(), 'aitk-repairctx-ws-'));
    dirs.push(workspacesDir);
    const controlPlane = createControlPlane({
      store: createInMemoryTaskStore(),
    });

    // Verification: first candidate fails unit-tests, repair verifies.
    let verifyCalls = 0;
    const verification: VerificationService = {
      verify: async ({ task }) =>
        manifest(task.taskId, verifyCalls++ === 0 ? 'failed' : 'verified'),
      publicKeyPem: () => 'pem',
    };

    // Reviewer steps return a disposition with a finding.
    const agentRuntime: AgentRuntime = {
      run: (async (assignment: AgentAssignment<unknown>) => ({
        status: 'completed',
        output:
          assignment.role === 'independent-reviewer'
            ? JSON.stringify({
                verdict: 'comment',
                summary: 'mostly fine',
                findings: [
                  {
                    severity: 'high',
                    message: 'missing null check',
                    path: 'src/x.ts',
                  },
                ],
              })
            : 'done',
        artifactIds: [],
        evidenceIds: [],
      })) as AgentRuntime['run'],
    };

    const contexts: Array<PlanContext | undefined> = [];
    const worker = createWorkflowWorker({
      controlPlane,
      engine: createInMemoryWorkflowEngine(),
      models: {
        'fake:test-model': createFakeModelPort({
          modelRef: 'fake:test-model',
        }),
      },
      router: createModelRouter([descriptor]),
      tools: createToolRegistry(),
      agentRuntime,
      planner: {
        plan: (task, context) => {
          contexts.push(context);
          return plan(task);
        },
      },
      workspaceBackend: createGitWorktreeBackend({ workspacesDir }),
      repositoryPathFor: () => repo,
      verification,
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
      objective: 'fix the tests',
      acceptanceCriteria: [
        { id: 'ac1', description: 'tests pass', verification: 'unit_test' },
      ],
    };
    const { task } = await controlPlane.submitTask(request);
    const result = await worker.runTask(
      task.taskId,
      new AbortController().signal,
    );

    expect(result.status).toBe('verified');
    expect(contexts).toHaveLength(2);
    expect(contexts[0]).toBeUndefined();
    expect(contexts[1]).toMatchObject({ repairCycle: 1 });
    expect(contexts[1]!.failedChecks).toContain('unit-tests:failed');
    expect(
      contexts[1]!.reviewFindings!.some(f => f.includes('missing null check')),
    ).toBe(true);
  });
});
