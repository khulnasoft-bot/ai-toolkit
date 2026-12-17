import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createPostgresTaskStore } from './pg-task-store';
import type {
  SubmitTaskRequest,
  VerificationManifest,
} from '@ai-toolkit/platform-contracts';
import { ValidationError } from '@ai-toolkit/platform-domain';
import { createControlPlane, type PublishPort } from './control-plane';
import { createInMemoryTaskStore } from './in-memory-task-store';
import {
  ApprovalRequestNotFoundError,
  ApprovalRequestStateError,
  ApprovalRequiredError,
  ApprovalStateError,
  VerifiedCandidateNotFoundError,
} from './control-plane';

const request: SubmitTaskRequest = {
  schemaVersion: '1.0',
  projectId: 'proj_appr',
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

const TREE_SHA = 'b'.repeat(40);
const TREE_SHA_V2 = 'e'.repeat(40);
const PATCH_ARTIFACT_ID = 'art_patch1';

function verifiedManifest(
  taskId: string,
  overrides: { manifestId?: string; treeSha?: string } = {},
): VerificationManifest {
  return {
    schemaVersion: '1.0',
    manifestId: overrides.manifestId ?? 'ver_1',
    taskId,
    repository: {
      provider: 'github',
      repositoryId: 'repo_1',
      baseSha: 'a'.repeat(40),
      candidateCommitSha: '',
      candidateTreeSha: overrides.treeSha ?? TREE_SHA,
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

async function seedVerifiedCandidate(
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

describe('approval requests', () => {
  it('creates a pending request bound to the verified manifest', async () => {
    const cp = createControlPlane({ store: createInMemoryTaskStore() });
    const { task } = await cp.submitTask(request);
    await seedVerifiedCandidate(cp, task.taskId);

    const created = await cp.requestApproval(task.taskId, {
      requestedBy: 'system',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });

    expect(created.requestId).toMatch(/^apreq_/);
    expect(created.status).toBe('pending');
    expect(created.action).toBe('publication');
    expect(created.candidateTreeSha).toBe(TREE_SHA);
    expect(created.repositoryId).toBe('repo_1');
    expect(created.baseSha).toBe('a'.repeat(40));
    expect(created.targetBranch).toBe('main');
    expect(created.manifestId).toBe('ver_1');
    expect(created.requestedBy).toBe('system');

    const stored = await cp.getTask(task.taskId);
    expect(stored!.events.map(e => e.eventType)).toContain(
      'approval.requested',
    );
  });

  it('is idempotent per candidate manifest', async () => {
    const cp = createControlPlane({ store: createInMemoryTaskStore() });
    const { task } = await cp.submitTask(request);
    await seedVerifiedCandidate(cp, task.taskId);

    const first = await cp.requestApproval(task.taskId);
    const second = await cp.requestApproval(task.taskId, {
      requestedBy: 'other',
    });
    expect(second.requestId).toBe(first.requestId);
    expect(second.requestedBy).toBe(first.requestedBy);

    const all = await cp.listApprovalRequests({ taskId: task.taskId });
    expect(all).toHaveLength(1);
  });

  it('rejects requests in the wrong state or without a verified candidate', async () => {
    const cp = createControlPlane({ store: createInMemoryTaskStore() });
    const { task } = await cp.submitTask(request);
    // Status gate fires first: a submitted task cannot request approval.
    await expect(cp.requestApproval(task.taskId)).rejects.toBeInstanceOf(
      ApprovalStateError,
    );

    // Verified status but no manifest artifact → no candidate to bind to.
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
    await expect(cp.requestApproval(task.taskId)).rejects.toBeInstanceOf(
      VerifiedCandidateNotFoundError,
    );
  });

  it('approving a request grants a fully bound approval usable by publish', async () => {
    const cp = createControlPlane({
      store: createInMemoryTaskStore(),
      publisher: okPublisher,
      repositoryPathFor: () => '/repos/svc',
    });
    const { task } = await cp.submitTask(request);
    await seedVerifiedCandidate(cp, task.taskId);

    const created = await cp.requestApproval(task.taskId);
    const decided = await cp.decideApprovalRequest(created.requestId, {
      decision: 'approved',
      decidedBy: 'alice',
      reason: 'looks good',
    });

    expect(decided.status).toBe('approved');
    expect(decided.decidedBy).toBe('alice');
    expect(decided.approvalId).toMatch(/^appr_/);

    // The granted approval must satisfy the publisher's full-binding rules.
    const grants = await cp.listApprovalRequests({ taskId: task.taskId });
    expect(grants[0]?.status).toBe('approved');

    const result = await cp.publish(task.taskId);
    expect(result.ok).toBe(true);
    const stored = await cp.getTask(task.taskId);
    expect(stored?.task.status).toBe('completed');
    expect(stored!.events.map(e => e.eventType)).toEqual(
      expect.arrayContaining(['approval.requested', 'approval.granted']),
    );
  });

  it('rejecting a request records the decision and blocks re-decision', async () => {
    const cp = createControlPlane({ store: createInMemoryTaskStore() });
    const { task } = await cp.submitTask(request);
    await seedVerifiedCandidate(cp, task.taskId);

    const created = await cp.requestApproval(task.taskId);
    const rejected = await cp.decideApprovalRequest(created.requestId, {
      decision: 'rejected',
      decidedBy: 'bob',
      reason: 'needs rework',
    });
    expect(rejected.status).toBe('rejected');
    expect(rejected.decisionReason).toBe('needs rework');

    await expect(
      cp.decideApprovalRequest(created.requestId, {
        decision: 'approved',
        decidedBy: 'alice',
      }),
    ).rejects.toBeInstanceOf(ApprovalRequestStateError);

    const stored = await cp.getTask(task.taskId);
    expect(stored!.events.map(e => e.eventType)).toContain('approval.rejected');
  });

  it('lazily expires pending requests past expiresAt', async () => {
    const cp = createControlPlane({ store: createInMemoryTaskStore() });
    const { task } = await cp.submitTask(request);
    await seedVerifiedCandidate(cp, task.taskId);

    const created = await cp.requestApproval(task.taskId, {
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });

    const fetched = await cp.getApprovalRequest(created.requestId);
    expect(fetched?.status).toBe('expired');

    const stored = await cp.getTask(task.taskId);
    expect(stored!.events.map(e => e.eventType)).toContain('approval.expired');

    await expect(
      cp.decideApprovalRequest(created.requestId, {
        decision: 'approved',
        decidedBy: 'alice',
      }),
    ).rejects.toBeInstanceOf(ApprovalRequestStateError);
  });

  it('fails closed when the verified candidate changed after the request', async () => {
    const cp = createControlPlane({ store: createInMemoryTaskStore() });
    const { task } = await cp.submitTask(request);
    await seedVerifiedCandidate(cp, task.taskId);

    const created = await cp.requestApproval(task.taskId);

    // A newer verified manifest supersedes the request's binding.
    await cp.recordArtifact(task.taskId, {
      kind: 'verification-manifest',
      content: JSON.stringify(
        verifiedManifest(task.taskId, {
          manifestId: 'ver_2',
          treeSha: TREE_SHA_V2,
        }),
      ),
    });

    await expect(
      cp.decideApprovalRequest(created.requestId, {
        decision: 'approved',
        decidedBy: 'alice',
      }),
    ).rejects.toBeInstanceOf(ApprovalRequestStateError);
  });

  it('publish without approval leaves a durable pending request', async () => {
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

    const pending = await cp.listApprovalRequests({
      taskId: task.taskId,
      status: 'pending',
    });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.candidateTreeSha).toBe(TREE_SHA);
  });

  it('validates decision input and unknown requests', async () => {
    const cp = createControlPlane({ store: createInMemoryTaskStore() });
    const { task } = await cp.submitTask(request);
    await seedVerifiedCandidate(cp, task.taskId);
    const created = await cp.requestApproval(task.taskId);

    await expect(
      cp.decideApprovalRequest(created.requestId, {
        decision: 'approved',
        decidedBy: '  ',
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    await expect(
      cp.decideApprovalRequest('apreq_missing', {
        decision: 'approved',
        decidedBy: 'alice',
      }),
    ).rejects.toBeInstanceOf(ApprovalRequestNotFoundError);
  });
});

const databaseUrl = process.env.DATABASE_URL;
const pgSuite = databaseUrl ? describe : describe.skip;

pgSuite('approval requests (postgres)', () => {
  let store: ReturnType<typeof createPostgresTaskStore>;
  let pool: Pool;

  beforeAll(async () => {
    store = createPostgresTaskStore({ connectionString: databaseUrl });
    pool = new Pool({ connectionString: databaseUrl });
    await pool.query(
      `insert into organizations (id, name) values ('org_appr', 'appr test')
       on conflict (id) do nothing`,
    );
    await pool.query(
      `insert into projects (id, organization_id, name)
       values ('proj_appr', 'org_appr', 'appr project') on conflict (id) do nothing`,
    );
    await pool.query(
      `insert into repositories (id, project_id, provider, external_id)
       values ('repo_1', 'proj_appr', 'github', 'acme/service')
       on conflict (id) do nothing`,
    );
    await pool.query(
      "delete from approval_requests where task_id like 'task_%'",
    );
  });

  afterAll(async () => {
    await store.close();
    await pool.end();
  });

  it('persists the request lifecycle across store instances', async () => {
    const cp = createControlPlane({ store });
    const { task } = await cp.submitTask({
      ...request,
      projectId: 'proj_appr',
    });
    await seedVerifiedCandidate(cp, task.taskId);

    const created = await cp.requestApproval(task.taskId, {
      requestedBy: 'system',
    });
    expect(created.status).toBe('pending');

    // Fresh store instance sees the durable request.
    const store2 = createPostgresTaskStore({
      connectionString: databaseUrl,
    });
    try {
      const fetched = await store2.getApprovalRequest(created.requestId);
      expect(fetched?.candidateTreeSha).toBe(TREE_SHA);
      expect(fetched?.manifestId).toBe('ver_1');
      const pending = await store2.listApprovalRequests({
        status: 'pending',
      });
      expect(pending.map(r => r.requestId)).toContain(created.requestId);
    } finally {
      await store2.close();
    }

    const decided = await cp.decideApprovalRequest(created.requestId, {
      decision: 'approved',
      decidedBy: 'alice',
    });
    expect(decided.status).toBe('approved');
    expect(decided.approvalId).toMatch(/^appr_/);

    const approvals = await store.listApprovals(task.taskId);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.nonce).toBeTruthy();
    expect(approvals[0]?.expiresAt).toBeTruthy();

    const stored = await cp.getTask(task.taskId);
    expect(stored!.events.map(e => e.eventType)).toEqual(
      expect.arrayContaining(['approval.requested', 'approval.granted']),
    );
  });
});
