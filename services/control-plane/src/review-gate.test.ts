import { describe, expect, it } from 'vitest';
import type {
  SubmitTaskRequest,
  VerificationManifest,
} from '@ai-toolkit/platform-contracts';
import {
  createControlPlane,
  IndependentReviewError,
  type PublishPort,
} from './control-plane';
import { createInMemoryTaskStore } from './in-memory-task-store';

const TREE_SHA = 'e'.repeat(40);
const OTHER_SHA = 'f'.repeat(40);
const PATCH_ARTIFACT_ID = 'art_patch_gate';

const request: SubmitTaskRequest = {
  schemaVersion: '1.0',
  projectId: 'proj_1',
  repository: {
    repositoryId: 'repo_1',
    provider: 'github',
    owner: 'acme',
    name: 'service',
    baseSha: 'a'.repeat(40),
  },
  objective: 'Add correlation IDs',
  acceptanceCriteria: [
    { id: 'AC-1', description: 'IDs propagate', verification: 'unit_test' },
  ],
};

function verifiedManifest(taskId: string): VerificationManifest {
  return {
    schemaVersion: '1.0',
    manifestId: 'ver_gate',
    taskId,
    repository: {
      provider: 'github',
      repositoryId: 'repo_1',
      baseSha: 'a'.repeat(40),
      candidateCommitSha: '',
      candidateTreeSha: TREE_SHA,
    },
    candidate: {
      patchSha256: 'c'.repeat(64),
      changedPaths: ['src/x.ts'],
      artifactId: PATCH_ARTIFACT_ID,
    },
    checks: [],
    verification: {
      status: 'verified',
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

const okPublisher: PublishPort = {
  publish: async () => ({
    ok: true,
    pr: {
      prId: 'pr_1',
      headBranch: 'aitk/task_x',
      baseBranch: 'main',
      title: 'draft',
      draft: true,
      createdAt: new Date().toISOString(),
    },
    auditEventId: 'audit_1',
  }),
};

/** Submits a task, persists the heuristic plan (contains review steps),
 *  drives it to verified with manifest + patch artifacts, and grants a
 *  fully bound approval. */
async function seedPublishableTask() {
  const cp = createControlPlane({
    store: createInMemoryTaskStore(),
    publisher: okPublisher,
    repositoryPathFor: () => '/repos/svc',
  });
  const { task } = await cp.submitTask(request);
  const plan = await cp.createPlan(task.taskId);
  expect(plan.steps.some(s => s.kind === 'review')).toBe(true);
  for (const status of [
    'validating',
    'queued',
    'planning',
    'running',
    'verifying',
    'verified',
  ] as const) {
    await cp.transition(task.taskId, status);
  }
  await cp.recordArtifact(task.taskId, {
    artifactId: PATCH_ARTIFACT_ID,
    kind: 'candidate-patch',
    content: 'diff --git a/src/x.ts b/src/x.ts',
    sha256: 'c'.repeat(64),
  });
  await cp.recordArtifact(task.taskId, {
    kind: 'verification-manifest',
    content: JSON.stringify(verifiedManifest(task.taskId)),
    metadata: { manifestId: 'ver_gate', verificationStatus: 'verified' },
  });
  await cp.grantApproval(task.taskId, {
    grantedBy: 'alice',
    candidateTreeSha: TREE_SHA,
    repositoryId: 'repo_1',
    baseSha: 'a'.repeat(40),
    targetBranch: 'main',
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    nonce: 'nonce-gate',
  });
  return { cp, taskId: task.taskId };
}

function reviewArtifact(
  taskId: string,
  overrides: {
    verdict?: string;
    role?: string;
    stepId?: string;
    agentRunId?: string;
    treeSha?: string;
  } = {},
) {
  return {
    kind: 'agent-review',
    content: JSON.stringify({
      stepId: overrides.stepId ?? 'step_independent_review',
      role: overrides.role ?? 'independent-reviewer',
      agentRunId: overrides.agentRunId ?? 'agent_run_1',
      disposition: {
        verdict: overrides.verdict ?? 'approve',
        summary: 'reviewed',
        findings: [],
      },
      recordedAt: new Date().toISOString(),
    }),
    metadata: {
      candidateTreeSha: overrides.treeSha ?? TREE_SHA,
      taskId,
    },
  };
}

function runsArtifact(
  taskId: string,
  runs: Array<Record<string, unknown>>,
  treeSha = TREE_SHA,
) {
  return {
    kind: 'agent-runs',
    content: JSON.stringify({ planId: 'plan_x', runs }),
    metadata: { candidateTreeSha: treeSha, taskId },
  };
}

const writerRun = {
  stepId: 'step_implement',
  kind: 'implement',
  role: 'implementer',
  agentRunId: 'agent_impl',
  status: 'completed',
};
const reviewRun = {
  stepId: 'step_independent_review',
  kind: 'review',
  role: 'independent-reviewer',
  agentRunId: 'agent_run_1',
  status: 'completed',
};

describe('publish independent-review gate', () => {
  it('rejects publication when the plan has review steps but no evidence exists', async () => {
    const { cp, taskId } = await seedPublishableTask();
    await expect(cp.publish(taskId)).rejects.toBeInstanceOf(
      IndependentReviewError,
    );
    // Task must not have advanced toward publication.
    expect((await cp.getTask(taskId))?.task.status).toBe('verified');
  });

  it('publishes when approving review evidence is bound to the candidate', async () => {
    const { cp, taskId } = await seedPublishableTask();
    await cp.recordArtifact(taskId, reviewArtifact(taskId));
    await cp.recordArtifact(
      taskId,
      runsArtifact(taskId, [writerRun, reviewRun]),
    );

    const result = await cp.publish(taskId);
    expect(result.ok).toBe(true);
    expect((await cp.getTask(taskId))?.task.status).toBe('completed');
  });

  it('rejects when a reviewer requested changes on this candidate', async () => {
    const { cp, taskId } = await seedPublishableTask();
    await cp.recordArtifact(
      taskId,
      reviewArtifact(taskId, { verdict: 'request_changes' }),
    );
    await expect(cp.publish(taskId)).rejects.toBeInstanceOf(
      IndependentReviewError,
    );
  });

  it('rejects approving evidence from a non-reviewer role', async () => {
    const { cp, taskId } = await seedPublishableTask();
    await cp.recordArtifact(
      taskId,
      reviewArtifact(taskId, { role: 'implementer' }),
    );
    await cp.recordArtifact(
      taskId,
      runsArtifact(taskId, [writerRun, reviewRun]),
    );
    await expect(cp.publish(taskId)).rejects.toBeInstanceOf(
      IndependentReviewError,
    );
  });

  it('rejects self-review: the approving agent run also did writer work', async () => {
    const { cp, taskId } = await seedPublishableTask();
    await cp.recordArtifact(
      taskId,
      reviewArtifact(taskId, { agentRunId: 'agent_impl' }),
    );
    await cp.recordArtifact(
      taskId,
      runsArtifact(taskId, [writerRun, reviewRun]),
    );
    await expect(cp.publish(taskId)).rejects.toBeInstanceOf(
      IndependentReviewError,
    );
  });

  it('ignores review evidence bound to a different candidate tree', async () => {
    const { cp, taskId } = await seedPublishableTask();
    await cp.recordArtifact(
      taskId,
      reviewArtifact(taskId, { treeSha: OTHER_SHA }),
    );
    await cp.recordArtifact(
      taskId,
      runsArtifact(taskId, [reviewRun], OTHER_SHA),
    );
    await expect(cp.publish(taskId)).rejects.toBeInstanceOf(
      IndependentReviewError,
    );
  });

  it('does not gate plans without review steps', async () => {
    const cp = createControlPlane({
      store: createInMemoryTaskStore(),
      publisher: okPublisher,
      repositoryPathFor: () => '/repos/svc',
      planner: {
        plan: async t => ({
          schemaVersion: '1.0',
          planId: 'plan_min',
          taskId: t.taskId,
          baseSha: t.repository.baseSha,
          createdAt: new Date().toISOString(),
          steps: [
            {
              stepId: 's1',
              kind: 'implement',
              role: 'implementer',
              title: '',
              instructions: '',
              allowedCapabilities: [],
              dependsOn: [],
            },
          ],
        }),
      },
    });
    const { task: t2 } = await cp.submitTask(request);
    await cp.createPlan(t2.taskId);
    for (const status of [
      'validating',
      'queued',
      'planning',
      'running',
      'verifying',
      'verified',
    ] as const) {
      await cp.transition(t2.taskId, status);
    }
    await cp.recordArtifact(t2.taskId, {
      artifactId: PATCH_ARTIFACT_ID,
      kind: 'candidate-patch',
      content: 'diff',
      sha256: 'c'.repeat(64),
    });
    await cp.recordArtifact(t2.taskId, {
      kind: 'verification-manifest',
      content: JSON.stringify(verifiedManifest(t2.taskId)),
      metadata: { manifestId: 'ver_gate', verificationStatus: 'verified' },
    });
    await cp.grantApproval(t2.taskId, {
      grantedBy: 'alice',
      candidateTreeSha: TREE_SHA,
      repositoryId: 'repo_1',
      baseSha: 'a'.repeat(40),
      targetBranch: 'main',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      nonce: 'nonce-gate2',
    });
    const result = await cp.publish(t2.taskId);
    expect(result.ok).toBe(true);
  });
});
