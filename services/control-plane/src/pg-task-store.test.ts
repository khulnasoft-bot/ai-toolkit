import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SubmitTaskRequest } from '@ai-toolkit/platform-contracts';
import { Pool } from 'pg';
import { createControlPlane } from './control-plane';
import { createPostgresTaskStore } from './pg-task-store';

const databaseUrl = process.env.DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

const request: SubmitTaskRequest = {
  schemaVersion: '1.0',
  projectId: 'proj_pg',
  repository: {
    repositoryId: 'repo_pg',
    provider: 'github',
    owner: 'o',
    name: 'r',
    baseSha: 'a'.repeat(40),
  },
  objective: 'pg store roundtrip',
  acceptanceCriteria: [
    { id: 'ac1', description: 'works', verification: 'unit_test' },
  ],
};

suite('postgres task store', () => {
  let store: ReturnType<typeof createPostgresTaskStore>;
  let pool: Pool;

  beforeAll(async () => {
    store = createPostgresTaskStore({ connectionString: databaseUrl });
    pool = new Pool({ connectionString: databaseUrl });
    // Seed the tenant rows the tasks FK requires.
    await pool.query(
      `insert into organizations (id, name) values ('org_pg', 'pg test')
       on conflict (id) do nothing`,
    );
    await pool.query(
      `insert into projects (id, organization_id, name)
       values ('proj_pg', 'org_pg', 'pg project') on conflict (id) do nothing`,
    );
    await pool.query(
      `insert into repositories (id, project_id, provider, external_id)
       values ('repo_pg', 'proj_pg', 'github', 'o/r') on conflict (id) do nothing`,
    );
    // Tests use unique project/task ids per run; clean slate for this suite.
    await pool.query("delete from task_events where task_id like 'task_%'");
    await pool.query(
      "delete from outbox_events where aggregate_id like 'task_%'",
    );
    await pool.query(
      "delete from approval_requests where task_id like 'task_%'",
    );
    await pool.query("delete from approvals where task_id like 'task_%'");
    await pool.query("delete from artifacts where task_id like 'task_%'");
    await pool.query("delete from task_plans where task_id like 'task_%'");
    await pool.query("delete from tasks where project_id = 'proj_pg'");
  });

  afterAll(async () => {
    await store.close();
    await pool.end();
  });

  it('persists a task with its event log across store instances', async () => {
    const cp = createControlPlane({ store });
    const created = await cp.submitTask(request);
    await cp.transition(created.task.taskId, 'validating');
    await cp.transition(created.task.taskId, 'queued');

    // Simulate a restart: a fresh store over the same database must see the
    // task, its events, and its current status.
    const store2 = createPostgresTaskStore({ connectionString: databaseUrl });
    try {
      const fetched = await store2.get(created.task.taskId);
      expect(fetched?.task.status).toBe('queued');
      expect(fetched?.task.version).toBe(3);
      expect(fetched?.events.map(e => e.eventType)).toEqual([
        'task.submitted',
        'task.validated',
      ]);
      const listed = await store2.listByProject('proj_pg');
      expect(listed.map(t => t.task.taskId)).toContain(created.task.taskId);
    } finally {
      await store2.close();
    }
  });

  it('enforces optimistic concurrency on save', async () => {
    const cp = createControlPlane({ store });
    const { task } = await cp.submitTask(request);
    const stored = await store.get(task.taskId);
    expect(stored).toBeDefined();
    const next = { ...stored!.task, version: stored!.task.version + 1 };
    expect(await store.save(next, stored!.task.version)).toBe(true);
    // Stale expected version must fail.
    expect(await store.save(next, stored!.task.version)).toBe(false);
  });

  it('saveWithEvents commits task and events atomically with concurrency checks', async () => {
    const cp = createControlPlane({ store });
    const { task } = await cp.submitTask(request);
    const stored = await store.get(task.taskId);
    expect(stored).toBeDefined();

    const next = {
      ...stored!.task,
      version: stored!.task.version + 1,
      status: 'validating' as const,
    };
    const event = {
      eventId: 'evt_atomic_1',
      eventType: 'task.validated',
      schemaVersion: '1.0',
      occurredAt: new Date().toISOString(),
      aggregateType: 'task',
      aggregateId: task.taskId,
      correlationId: task.taskId,
      producer: { service: 'test', identity: 'test' },
      payload: {},
    };

    expect(
      await store.saveWithEvents!(next, stored!.task.version, [event]),
    ).toBe(true);
    // Stale expected version must roll back — no duplicate event row.
    expect(
      await store.saveWithEvents!(next, stored!.task.version, [event]),
    ).toBe(false);

    const fetched = await store.get(task.taskId);
    expect(fetched?.task.status).toBe('validating');
    expect(
      fetched?.events.filter(e => e.eventId === 'evt_atomic_1'),
    ).toHaveLength(1);
  });

  it('writes domain events to the outbox in the same transaction', async () => {
    const cp = createControlPlane({ store });
    const { task } = await cp.submitTask(request);
    await cp.transition(task.taskId, 'validating');

    const { rows } = await pool.query<{
      event_type: string;
      published_at: Date | null;
    }>(
      `select event_type, published_at from outbox_events
       where aggregate_id = $1 order by created_at asc`,
      [task.taskId],
    );
    expect(rows.map(r => r.event_type)).toEqual([
      'task.submitted',
      'task.validated',
    ]);
    expect(rows.every(r => r.published_at === null)).toBe(true);
  });

  it('persists plans, artifacts and approvals', async () => {
    const cp = createControlPlane({ store });
    const { task } = await cp.submitTask(request);

    const plan = await cp.createPlan(task.taskId);
    const planAgain = await cp.createPlan(task.taskId);
    expect(planAgain.planId).toBe(plan.planId);

    const artifact = await cp.recordArtifact(task.taskId, {
      kind: 'candidate-patch',
      content: 'diff --git a/x b/x',
      sha256: 'f'.repeat(64),
    });
    const artifacts = await cp.listArtifacts(task.taskId);
    expect(artifacts.map(a => a.artifactId)).toContain(artifact.artifactId);
    expect(await store.getArtifact(task.taskId, artifact.artifactId)).toEqual(
      artifact,
    );

    // Drive to verified and grant an approval.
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
      kind: 'verification-manifest',
      content: JSON.stringify({
        manifestId: 'ver_pg',
        verification: { status: 'verified' },
        repository: { candidateTreeSha: 'b'.repeat(40) },
        candidate: {
          artifactId: artifact.artifactId,
          patchSha256: 'f'.repeat(64),
        },
      }),
    });
    const grant = await cp.grantApproval(task.taskId, {
      grantedBy: 'alice',
      candidateTreeSha: 'b'.repeat(40),
    });
    const approvals = await store.listApprovals(task.taskId);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.approvalId).toBe(grant.approvalId);
    expect(approvals[0]?.grantedBy).toBe('alice');
  });
});
