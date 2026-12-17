import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  EventEnvelope,
  SubmitTaskRequest,
} from '@ai-toolkit/platform-contracts';
import { Pool } from 'pg';
import { createControlPlane } from './control-plane';
import { createPostgresTaskStore } from './pg-task-store';
import { createOutboxRelay, type EventTransport } from './outbox-relay';

const databaseUrl = process.env.DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

const request: SubmitTaskRequest = {
  schemaVersion: '1.0',
  projectId: 'proj_outbox',
  repository: {
    repositoryId: 'repo_outbox',
    provider: 'github',
    owner: 'o',
    name: 'r',
    baseSha: 'a'.repeat(40),
  },
  objective: 'outbox relay',
  acceptanceCriteria: [
    { id: 'ac1', description: 'works', verification: 'unit_test' },
  ],
};

suite('outbox relay', () => {
  let pool: Pool;
  let store: ReturnType<typeof createPostgresTaskStore>;

  beforeAll(async () => {
    store = createPostgresTaskStore({ connectionString: databaseUrl });
    pool = new Pool({ connectionString: databaseUrl });
    await pool.query(
      `insert into organizations (id, name) values ('org_outbox', 'outbox')
       on conflict (id) do nothing`,
    );
    await pool.query(
      `insert into projects (id, organization_id, name)
       values ('proj_outbox', 'org_outbox', 'outbox project')
       on conflict (id) do nothing`,
    );
    await pool.query(
      `insert into repositories (id, project_id, provider, external_id)
       values ('repo_outbox', 'proj_outbox', 'github', 'o/r')
       on conflict (id) do nothing`,
    );
  });

  afterAll(async () => {
    await store.close();
    await pool.end();
  });

  it('delivers unpublished events exactly once and marks them published', async () => {
    const cp = createControlPlane({ store });
    const { task } = await cp.submitTask(request);
    await cp.transition(task.taskId, 'validating');

    const received: EventEnvelope[] = [];
    const transport: EventTransport = {
      publish: async event => {
        received.push(event);
      },
    };
    const relay = createOutboxRelay({
      connectionString: databaseUrl,
      transport,
      batchSize: 500,
    });
    try {
      const delivered = await relay.drain();
      expect(delivered).toBeGreaterThanOrEqual(2);
      const mine = received.filter(e => e.aggregateId === task.taskId);
      expect(mine.map(e => e.eventType)).toEqual([
        'task.submitted',
        'task.validated',
      ]);
      // Second drain delivers nothing new for this task.
      const before = received.length;
      await relay.drain();
      expect(received.length).toBe(before);
    } finally {
      await relay.close();
    }
  });

  it('leaves events unpublished when the transport fails', async () => {
    const cp = createControlPlane({ store });
    const { task } = await cp.submitTask({
      ...request,
      objective: 'outbox failure',
    });

    const failing: EventTransport = {
      publish: async () => {
        throw new Error('transport down');
      },
    };
    const relay = createOutboxRelay({
      connectionString: databaseUrl,
      transport: failing,
    });
    await expect(relay.drain()).rejects.toThrow('transport down');
    await relay.close();

    const { rows } = await pool.query<{ published_at: Date | null }>(
      `select published_at from outbox_events where aggregate_id = $1`,
      [task.taskId],
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every(r => r.published_at === null)).toBe(true);
  });
});
