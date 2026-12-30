import { describe, expect, it } from 'vitest';
import type {
  SubmitTaskRequest,
  VerificationManifest,
} from '@ai-toolkit/platform-contracts';
import {
  createControlPlane,
  type ApprovalGrantInput,
  type PublishPort,
} from './control-plane';
import { createInMemoryTaskStore } from './in-memory-task-store';
import {
  ApprovalRequiredError,
  ApprovalStateError,
  PlanCreationConflictError,
  PublicationStateError,
  PublicationUnavailableError,
  TaskNotFoundError,
} from './control-plane';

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

describe('control plane', () => {
  it('submits, reads, lists and cancels a task', async () => {
    const cp = createControlPlane({ store: createInMemoryTaskStore() });
    const created = await cp.submitTask(request);
    expect(created.task.status).toBe('submitted');
    expect(created.events[0]?.eventType).toBe('task.submitted');

    const fetched = await cp.getTask(created.task.taskId);
    expect(fetched?.task.taskId).toBe(created.task.taskId);

    const listed = await cp.listTasks('proj_1');
    expect(listed).toHaveLength(1);

    const cancelled = await cp.cancelTask(created.task.taskId);
    expect(cancelled.task.status).toBe('cancelled');
    expect(cancelled.task.version).toBe(2);
    expect(cancelled.events.map(e => e.eventType)).toContain('task.cancelled');
  });

  it('returns undefined / throws for unknown tasks', async () => {
    const cp = createControlPlane({ store: createInMemoryTaskStore() });
    expect(await cp.getTask('task_missing')).toBeUndefined();
    await expect(cp.cancelTask('task_missing')).rejects.toBeInstanceOf(
      TaskNotFoundError,
    );
  });

  it('creates and persists a plan without advancing task execution', async () => {
    const cp = createControlPlane({ store: createInMemoryTaskStore() });
    const { task, events } = await cp.submitTask(request);

    const plan = await cp.createPlan(task.taskId);
    const repeated = await cp.createPlan(task.taskId);

    expect(plan.taskId).toBe(task.taskId);
    expect(await cp.getPlan(task.taskId)).toEqual(plan);
    expect(repeated.planId).toBe(plan.planId);
    expect(await cp.getTask(task.taskId)).toMatchObject({
      task: { status: 'submitted' },
      events,
    });
  });

  it('only creates a new plan for a submitted task', async () => {
    const cp = createControlPlane({ store: createInMemoryTaskStore() });
    const { task } = await cp.submitTask(request);
    await cp.transition(task.taskId, 'validating');

    await expect(cp.createPlan(task.taskId)).rejects.toBeInstanceOf(
      PlanCreationConflictError,
    );
  });
});

const TREE_SHA = 'b'.repeat(40);
const PATCH_ARTIFACT_ID = 'art_patch1';

function verifiedManifest(taskId: string): VerificationManifest {
  return {
    schemaVersion: '1.0',
    manifestId: 'ver_1',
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

async function driveToVerified(
  cp: ReturnType<typeof createControlPlane>,
  taskId: string,
) {
  for (const status of [
    'validating',
    'queued',
    'planning',
    'running',
    'verifying',
    'verified',
  ] as const) {
    await cp.transition(taskId, status);
  }
}

async function seedVerifiedCandidate(
  cp: ReturnType<typeof createControlPlane>,
  taskId: string,
) {
  await driveToVerified(cp, taskId);
  await cp.recordArtifact(taskId, {
    artifactId: PATCH_ARTIFACT_ID,
    kind: 'candidate-patch',
    content: 'diff --git a/src/x.ts b/src/x.ts',
    sha256: 'c'.repeat(64),
  });
  await cp.recordArtifact(taskId, {
    kind: 'verification-manifest',
    content: JSON.stringify(verifiedManifest(taskId)),
    metadata: { manifestId: 'ver_1', verificationStatus: 'verified' },
  });
}

function approval(
  overrides: Partial<ApprovalGrantInput> = {},
): ApprovalGrantInput {
  return {
    grantedBy: 'alice',
    candidateTreeSha: TREE_SHA,
    repositoryId: 'repo_1',
    baseSha: 'a'.repeat(40),
    targetBranch: 'main',
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    nonce: 'nonce-1',
    ...overrides,
  };
}

const okPublisher: PublishPort = {
  publish: async () => ({
    ok: true,
    pr: {
      prId: 'pr_1',
      url: 'https://example.test/pr/1',
      headBranch: 'aitk/task_x',
      baseBranch: 'main',
      title: 'draft',
      draft: true,
      createdAt: new Date().toISOString(),
    },
    auditEventId: 'audit_1',
  }),
};

describe('artifacts and publication', () => {
  it('records and lists task artifacts', async () => {
    const cp = createControlPlane({ store: createInMemoryTaskStore() });
    const { task } = await cp.submitTask(request);

    const artifact = await cp.recordArtifact(task.taskId, {
      kind: 'agent-output',
      content: 'notes',
    });
    expect(artifact.artifactId).toMatch(/^art_/);

    const artifacts = await cp.listArtifacts(task.taskId);
    expect(artifacts.map(a => a.kind)).toEqual(['agent-output']);
    expect(
      (await cp.getTask(task.taskId))?.events.map(e => e.eventType),
    ).toContain('artifact.created');
  });

  it('rejects artifact listing for unknown tasks', async () => {
    const cp = createControlPlane({ store: createInMemoryTaskStore() });
    await expect(cp.listArtifacts('task_missing')).rejects.toBeInstanceOf(
      TaskNotFoundError,
    );
  });

  it('grants an approval bound to the verified candidate', async () => {
    const cp = createControlPlane({ store: createInMemoryTaskStore() });
    const { task } = await cp.submitTask(request);
    await seedVerifiedCandidate(cp, task.taskId);

    const grant = await cp.grantApproval(task.taskId, approval());
    expect(grant.taskId).toBe(task.taskId);
    expect(grant.approvalId).toMatch(/^appr_/);
    expect(grant.candidateTreeSha).toBe(TREE_SHA);
  });

  it('rejects approval before a verified candidate exists', async () => {
    const cp = createControlPlane({ store: createInMemoryTaskStore() });
    const { task } = await cp.submitTask(request);
    await expect(
      cp.grantApproval(task.taskId, approval()),
    ).rejects.toBeInstanceOf(ApprovalStateError);
  });

  it('rejects approval bound to a different candidate tree', async () => {
    const cp = createControlPlane({ store: createInMemoryTaskStore() });
    const { task } = await cp.submitTask(request);
    await seedVerifiedCandidate(cp, task.taskId);
    await expect(
      cp.grantApproval(
        task.taskId,
        approval({ candidateTreeSha: 'd'.repeat(40) }),
      ),
    ).rejects.toBeInstanceOf(ApprovalStateError);
  });

  it('publishes a verified candidate end-to-end to completed', async () => {
    const cp = createControlPlane({
      store: createInMemoryTaskStore(),
      publisher: okPublisher,
      repositoryPathFor: () => '/repos/svc',
    });
    const { task } = await cp.submitTask(request);
    await seedVerifiedCandidate(cp, task.taskId);
    await cp.grantApproval(task.taskId, approval());

    const result = await cp.publish(task.taskId);
    expect(result.ok).toBe(true);

    const stored = await cp.getTask(task.taskId);
    expect(stored?.task.status).toBe('completed');
    expect(stored!.events.map(e => e.eventType)).toContain('draft_pr.created');
  });

  it('requires an approval when the task policy mandates one', async () => {
    const cp = createControlPlane({
      store: createInMemoryTaskStore(),
      publisher: okPublisher,
      repositoryPathFor: () => '/repos/svc',
    });
    const { task } = await cp.submitTask(request);
    await seedVerifiedCandidate(cp, task.taskId);

    await expect(cp.publish(task.taskId)).rejects.toBeInstanceOf(
      ApprovalRequiredError,
    );
    // The task stays verified so a later approved attempt can proceed.
    expect((await cp.getTask(task.taskId))?.task.status).toBe('verified');
  });

  it('keeps the task awaiting authorization when the publisher rejects', async () => {
    const rejecting: PublishPort = {
      publish: async () => ({ ok: false, reason: 'manifest_expired' }),
    };
    const cp = createControlPlane({
      store: createInMemoryTaskStore(),
      publisher: rejecting,
      repositoryPathFor: () => '/repos/svc',
    });
    const { task } = await cp.submitTask(request);
    await seedVerifiedCandidate(cp, task.taskId);
    await cp.grantApproval(task.taskId, approval());

    const result = await cp.publish(task.taskId);
    expect(result).toEqual({ ok: false, reason: 'manifest_expired' });
    const stored = await cp.getTask(task.taskId);
    expect(stored?.task.status).toBe('awaiting_publication_authorization');
    expect(stored!.events.map(e => e.eventType)).toContain(
      'publication.rejected',
    );
  });

  it('fails closed when no publisher is configured', async () => {
    const cp = createControlPlane({ store: createInMemoryTaskStore() });
    const { task } = await cp.submitTask(request);
    await seedVerifiedCandidate(cp, task.taskId);
    await expect(cp.publish(task.taskId)).rejects.toBeInstanceOf(
      PublicationUnavailableError,
    );
  });

  it('rejects publish without a verified candidate or in wrong state', async () => {
    const cp = createControlPlane({
      store: createInMemoryTaskStore(),
      publisher: okPublisher,
      repositoryPathFor: () => '/repos/svc',
    });
    const { task } = await cp.submitTask(request);
    await expect(cp.publish(task.taskId)).rejects.toBeInstanceOf(
      PublicationStateError,
    );

    await seedVerifiedCandidate(cp, task.taskId);
    await cp.grantApproval(task.taskId, approval());
    await cp.publish(task.taskId); // completes; second publish must fail
    await expect(cp.publish(task.taskId)).rejects.toBeInstanceOf(
      PublicationStateError,
    );
  });
});

describe('non-task aggregate outbox fan-out', () => {
  function captureOutbox() {
    const appended: import('@ai-toolkit/platform-contracts').EventEnvelope[] =
      [];
    return {
      appended,
      outbox: {
        append: async (events: typeof appended) => {
          appended.push(...events);
        },
      },
    };
  }

  it('emits a verification aggregate envelope when a manifest is recorded', async () => {
    const { appended, outbox } = captureOutbox();
    const cp = createControlPlane({
      store: createInMemoryTaskStore(),
      outbox,
    });
    const { task } = await cp.submitTask(request);
    await seedVerifiedCandidate(cp, task.taskId);

    const agg = appended.find(e => e.aggregateType === 'verification');
    expect(agg).toBeDefined();
    expect(agg!.aggregateId).toBe('ver_1');
    expect(agg!.eventType).toBe('verification.completed');
    expect(agg!.projectId).toBe('proj_1');
    expect(agg!.correlationId).toBe(task.taskId);
    expect(agg!.causationId).toBeTruthy();
    // Task-aggregate events must not leak into the generic outbox.
    expect(appended.every(e => e.aggregateType !== 'task')).toBe(true);
  });

  it('emits draft-pr and publication aggregate envelopes on publish', async () => {
    const { appended, outbox } = captureOutbox();
    const cp = createControlPlane({
      store: createInMemoryTaskStore(),
      publisher: okPublisher,
      repositoryPathFor: () => '/repos/svc',
      outbox,
    });
    const { task } = await cp.submitTask(request);
    await seedVerifiedCandidate(cp, task.taskId);
    await cp.grantApproval(task.taskId, approval());
    await cp.publish(task.taskId);

    const pr = appended.find(e => e.aggregateType === 'draft-pr');
    expect(pr).toBeDefined();
    expect(pr!.aggregateId).toBe('pr_1');
    expect(pr!.eventType).toBe('draft_pr.created');
  });

  it('emits a publication aggregate envelope on publisher rejection', async () => {
    const { appended, outbox } = captureOutbox();
    const rejecting: PublishPort = {
      publish: async () => ({ ok: false, reason: 'manifest_expired' }),
    };
    const cp = createControlPlane({
      store: createInMemoryTaskStore(),
      publisher: rejecting,
      repositoryPathFor: () => '/repos/svc',
      outbox,
    });
    const { task } = await cp.submitTask(request);
    await seedVerifiedCandidate(cp, task.taskId);
    await cp.grantApproval(task.taskId, approval());
    await cp.publish(task.taskId);

    const pub = appended.find(e => e.aggregateType === 'publication');
    expect(pub).toBeDefined();
    expect(pub!.aggregateId).toBe('ver_1');
    expect(pub!.eventType).toBe('publication.rejected');
  });

  it('does not fail the operation when the outbox append fails', async () => {
    const cp = createControlPlane({
      store: createInMemoryTaskStore(),
      publisher: okPublisher,
      repositoryPathFor: () => '/repos/svc',
      outbox: {
        append: async () => {
          throw new Error('outbox down');
        },
      },
    });
    const { task } = await cp.submitTask(request);
    await seedVerifiedCandidate(cp, task.taskId);
    await cp.grantApproval(task.taskId, approval());

    const result = await cp.publish(task.taskId);
    expect(result.ok).toBe(true);
    expect((await cp.getTask(task.taskId))?.task.status).toBe('completed');
  });
});
