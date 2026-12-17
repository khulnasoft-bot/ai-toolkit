import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createStepHandlerRegistry } from '@ai-toolkit/platform-workflow';
import type { WorkflowManifest } from '@ai-toolkit/platform-workflow';
import { createPostgresWorkflowEngine } from './engine';

const DATABASE_URL = process.env.DATABASE_URL;
const describePg = DATABASE_URL ? describe : describe.skip;

const pool = DATABASE_URL ? new Pool({ connectionString: DATABASE_URL }) : null;

let orgId = '';
let projectId = '';
let taskSeq = 0;

async function seedTask(): Promise<string> {
  const taskId = `task_wf_${Date.now()}_${taskSeq++}`;
  await pool!.query(
    `insert into tasks (id, project_id, status, spec) values ($1, $2, 'running', '{}'::jsonb)`,
    [taskId, projectId],
  );
  return taskId;
}

function manifest(steps: WorkflowManifest['steps']): WorkflowManifest {
  return { workflowId: 'test_wf', version: '1.0', steps };
}

function registryWith(
  handlers: Parameters<
    ReturnType<typeof createStepHandlerRegistry>['register']
  >[0][],
) {
  const registry = createStepHandlerRegistry();
  for (const h of handlers) registry.register(h);
  return registry;
}

const sleep = () => Promise.resolve();

function onAbort(signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve();
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

async function waitFor(
  fn: () => Promise<boolean>,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error('waitFor timed out');
}

describePg('postgres workflow engine (crash injection)', () => {
  beforeAll(async () => {
    orgId = `org_wf_${Date.now()}`;
    projectId = `proj_wf_${Date.now()}`;
    await pool!.query(
      `insert into organizations (id, name) values ($1, 'wf')`,
      [orgId],
    );
    await pool!.query(
      `insert into projects (id, organization_id, name) values ($1, $2, 'wf')`,
      [projectId, orgId],
    );
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('C1: drives a multi-step manifest to completion, chaining outputs', async () => {
    const calls: unknown[] = [];
    const engine = createPostgresWorkflowEngine({
      connectionString: DATABASE_URL!,
      registry: registryWith([
        {
          handlerId: 'double',
          version: 1,
          run: async input => {
            calls.push(input);
            return (input as number) * 2;
          },
        },
        {
          handlerId: 'plusOne',
          version: 1,
          run: async input => (input as number) + 1,
        },
      ]),
      defaults: { sleep },
    });
    try {
      const taskId = await seedTask();
      const m = manifest([
        { stepKey: 's1', handlerId: 'double', handlerVersion: 1 },
        { stepKey: 's2', handlerId: 'plusOne', handlerVersion: 1 },
      ]);
      const run = await engine.start(m, 21, { taskId });
      expect(run.status).toBe('pending');

      const done = await engine.drive(run.runId);
      expect(done?.status).toBe('completed');
      expect(done?.result).toBe(43); // (21*2)+1
      expect(calls).toEqual([21]);

      const steps = await pool!.query(
        `select step_key, status, attempt from task_steps where task_run_id = $1 order by step_key`,
        [run.runId],
      );
      expect(steps.rows.map(r => r.status)).toEqual(['completed', 'completed']);
    } finally {
      await engine.close();
    }
  });

  it('C2/C3: crash mid-run resumes; completed steps are memoized, not re-run', async () => {
    const counts = { s1: 0, s2: 0 };
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));

    const makeRegistry = () =>
      registryWith([
        {
          handlerId: 'count1',
          version: 1,
          run: async input => {
            counts.s1++;
            return { n: (input as { n: number }).n + 1 };
          },
        },
        {
          handlerId: 'hang2',
          version: 1,
          run: async input => {
            counts.s2++;
            await gate; // simulate crash: never resolves until test ends
            return input;
          },
        },
      ]);

    // Executor 1: claims and starts driving; s1 completes, s2 hangs.
    const e1 = createPostgresWorkflowEngine({
      connectionString: DATABASE_URL!,
      workerId: 'e1',
      registry: makeRegistry(),
      defaults: { sleep, claimTtlMs: 300, heartbeatMs: 0, cancelPollMs: 50 },
    });
    let zombie: Promise<unknown> = Promise.resolve();
    try {
      const taskId = await seedTask();
      const m = manifest([
        { stepKey: 's1', handlerId: 'count1', handlerVersion: 1 },
        {
          stepKey: 's2',
          handlerId: 'hang2',
          handlerVersion: 1,
          retry: { maxAttempts: 3 },
        },
      ]);
      const run = await e1.start(m, { n: 0 }, { taskId });

      zombie = e1.drive(run.runId); // do not await — it will hang on s2
      zombie.catch(() => undefined);

      // Wait until s1 is committed and s2 is running under e1.
      await waitFor(async () => {
        const r = await pool!.query(
          `select count(*)::int as n from task_steps
           where task_run_id = $1 and step_key = 's1' and status = 'completed'`,
          [run.runId],
        );
        return r.rows[0].n === 1;
      });

      // "Crash": e1's lease expires (heartbeat disabled, TTL 300ms) and its
      // hung handler is abandoned. e2 reclaims and re-drives the run.
      await new Promise(r => setTimeout(r, 400));
      // Swap s2's handler for a completing one on e2's registry is not
      // possible post-registration; instead e2 uses a registry where hang2
      // resolves immediately.
      const e2b = createPostgresWorkflowEngine({
        connectionString: DATABASE_URL!,
        workerId: 'e2b',
        registry: registryWith([
          {
            handlerId: 'count1',
            version: 1,
            run: async input => {
              counts.s1++;
              return input;
            },
          },
          {
            handlerId: 'hang2',
            version: 1,
            run: async input => input, // recovered executor finishes s2
          },
        ]),
        defaults: {
          sleep,
          claimTtlMs: 5_000,
          heartbeatMs: 0,
          cancelPollMs: 50,
        },
      });
      try {
        const done = await e2b.drive(run.runId);
        expect(done.status).toBe('completed');
      } finally {
        await e2b.close();
      }

      // s1 memoized: executed once total despite two drives.
      expect(counts.s1).toBe(1);
      // s2's crashed attempt ran the e1 handler once; the recovered attempt
      // used e2b's separate handler closure.
      expect(counts.s2).toBe(1);

      const attempts = await pool!.query(
        `select a.attempt, a.status from workflow_step_attempts a
         join task_steps s on s.id = a.task_step_id
         where s.task_run_id = $1 and s.step_key = 's2' order by a.attempt`,
        [run.runId],
      );
      // The crashed attempt stays 'running' as evidence; the recovered
      // attempt completed.
      expect(attempts.rows).toHaveLength(2);
      expect(attempts.rows[0].status).toBe('running');
      expect(attempts.rows[1].status).toBe('completed');
    } finally {
      release();
      await Promise.allSettled([zombie]);
      await e1.close();
    }
  });

  it('C4: retry policy retries transient failures within maxAttempts', async () => {
    let n = 0;
    const engine = createPostgresWorkflowEngine({
      connectionString: DATABASE_URL!,
      registry: registryWith([
        {
          handlerId: 'flaky',
          version: 1,
          run: async () => {
            n++;
            if (n < 3) throw new Error('transient');
            return 'ok';
          },
        },
      ]),
      defaults: { sleep },
    });
    try {
      const taskId = await seedTask();
      const m = manifest([
        {
          stepKey: 's1',
          handlerId: 'flaky',
          handlerVersion: 1,
          retry: { maxAttempts: 3, backoffMs: 0 },
        },
      ]);
      const run = await engine.start(m, null, { taskId });
      const done = await engine.drive(run.runId);
      expect(done.status).toBe('completed');
      expect(done.result).toBe('ok');
      expect(n).toBe(3);

      const attempts = await pool!.query(
        `select a.status from workflow_step_attempts a
         join task_steps s on s.id = a.task_step_id
         where s.task_run_id = $1 order by a.attempt`,
        [run.runId],
      );
      expect(attempts.rows.map(r => r.status)).toEqual([
        'failed',
        'failed',
        'completed',
      ]);
    } finally {
      await engine.close();
    }
  });

  it('C5: terminal failure marks step and run failed with error_json', async () => {
    const engine = createPostgresWorkflowEngine({
      connectionString: DATABASE_URL!,
      registry: registryWith([
        {
          handlerId: 'bad',
          version: 1,
          run: async () => {
            throw new Error('boom');
          },
        },
      ]),
      defaults: { sleep },
    });
    try {
      const taskId = await seedTask();
      const run = await engine.start(
        manifest([{ stepKey: 's1', handlerId: 'bad', handlerVersion: 1 }]),
        null,
        { taskId },
      );
      const done = await engine.drive(run.runId);
      expect(done.status).toBe('failed');
      expect(done.error?.message).toContain('boom');

      const step = await pool!.query(
        `select status, error_json from task_steps where task_run_id = $1`,
        [run.runId],
      );
      expect(step.rows[0].status).toBe('failed');
      expect(step.rows[0].error_json.message).toContain('boom');
    } finally {
      await engine.close();
    }
  });

  it('C6: missing handler version fails closed with handler_version_missing', async () => {
    const engine = createPostgresWorkflowEngine({
      connectionString: DATABASE_URL!,
      registry: registryWith([]),
      defaults: { sleep },
    });
    try {
      const taskId = await seedTask();
      const run = await engine.start(
        manifest([{ stepKey: 's1', handlerId: 'ghost', handlerVersion: 9 }]),
        null,
        { taskId },
      );
      const done = await engine.drive(run.runId);
      expect(done.status).toBe('failed');
      expect(done.error?.code).toBe('handler_version_missing');
    } finally {
      await engine.close();
    }
  });

  it('C7: a second engine cannot claim a leased run; reclaim works after expiry', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const handler = {
      handlerId: 'slow',
      version: 1,
      run: async (input: unknown) => {
        await gate;
        return input;
      },
    };
    const e1 = createPostgresWorkflowEngine({
      connectionString: DATABASE_URL!,
      workerId: 'c7a',
      registry: registryWith([handler]),
      defaults: { sleep, claimTtlMs: 300, heartbeatMs: 0, cancelPollMs: 50 },
    });
    const e2 = createPostgresWorkflowEngine({
      connectionString: DATABASE_URL!,
      workerId: 'c7b',
      registry: registryWith([handler]),
      defaults: { sleep, claimTtlMs: 5_000, heartbeatMs: 0, cancelPollMs: 50 },
    });
    let zombie: Promise<unknown> = Promise.resolve();
    try {
      const taskId = await seedTask();
      const run = await e1.start(
        manifest([
          {
            stepKey: 's1',
            handlerId: 'slow',
            handlerVersion: 1,
            retry: { maxAttempts: 3 },
          },
        ]),
        'x',
        { taskId },
      );
      zombie = e1.drive(run.runId);
      zombie.catch(() => undefined);
      await waitFor(async () => {
        const r = await e1.get(run.runId);
        return r?.status === 'running';
      });

      // While e1 holds the lease, e2 cannot claim the run.
      expect(await e2.drive(run.runId)).toMatchObject({
        status: 'running',
      });

      // Lease expires; e2 reclaims and (after we release the gate) completes.
      await new Promise(r => setTimeout(r, 400));
      release();
      const done = await e2.drive(run.runId);
      expect(done.status).toBe('completed');
    } finally {
      release();
      await Promise.allSettled([zombie]);
      await e1.close();
      await e2.close();
    }
  });

  it('C8: requestCancel stops the run at a step boundary and skips pending steps', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const engine = createPostgresWorkflowEngine({
      connectionString: DATABASE_URL!,
      registry: registryWith([
        {
          handlerId: 'step',
          version: 1,
          run: async (input: unknown, ctx) => {
            // Hold each step open until released or cancelled.
            await Promise.race([gate, onAbort(ctx.signal)]);
            if (ctx.signal.aborted) throw new Error('cancelled');
            return input;
          },
        },
      ]),
      defaults: { sleep, cancelPollMs: 20, claimTtlMs: 5_000 },
    });
    try {
      const taskId = await seedTask();
      const run = await engine.start(
        manifest([
          { stepKey: 's1', handlerId: 'step', handlerVersion: 1 },
          { stepKey: 's2', handlerId: 'step', handlerVersion: 1 },
        ]),
        null,
        { taskId },
      );

      const drivePromise = engine.drive(run.runId);
      // Wait until s1 is claimed/running, then request cancellation.
      await waitFor(async () => {
        const r = await pool!.query(
          `select status from task_steps
           where task_run_id = $1 and step_key = 's1'`,
          [run.runId],
        );
        return r.rows[0]?.status === 'running';
      });
      await engine.requestCancel(run.runId);
      // Let the cancel poll (20ms) observe the flag before releasing.
      await new Promise(r => setTimeout(r, 60));
      release();

      const done = await drivePromise;
      expect(done.status).toBe('cancelled');

      const steps = await pool!.query(
        `select step_key, status from task_steps
         where task_run_id = $1 order by step_key`,
        [run.runId],
      );
      const byKey = Object.fromEntries(
        steps.rows.map(r => [r.step_key, r.status]),
      );
      expect(byKey.s2).toBe('skipped');
      // s1 may have committed before cancellation was observed, or been
      // skipped itself — cancellation is cooperative at step boundaries.
      expect(['completed', 'skipped']).toContain(byKey.s1);
    } finally {
      release();
      await engine.close();
    }
  });
});
