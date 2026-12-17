import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createPostgresLeaseManager } from './pg-lease-manager';

const databaseUrl = process.env.DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite('postgres lease manager', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl });
    await pool.query(
      "delete from worker_leases where job_id like 'task_lease_%'",
    );
  });

  afterAll(async () => {
    await pool.query(
      "delete from worker_leases where job_id like 'task_lease_%'",
    );
    await pool.end();
  });

  it('acquires leases with monotonically increasing fencing tokens', async () => {
    const leases = createPostgresLeaseManager({
      pool,
      workerId: 'worker_a',
    });
    const taskId = 'task_lease_fence';

    const first = await leases.acquire(taskId, 60_000);
    const second = await leases.acquire(taskId, 60_000);
    expect(second.fencingToken).toBe(first.fencingToken + 1);
    expect(second.leaseId).not.toBe(first.leaseId);

    // The superseded lease must fail fencing checks.
    await expect(leases.assertCurrent(first)).rejects.toThrow(/stale lease/);
    await expect(leases.heartbeat(first)).rejects.toThrow(/stale lease/);
    await leases.assertCurrent(second);
    await leases.release(second);
    await leases.close();
  });

  it('heartbeats extend expiry and release removes the row', async () => {
    const leases = createPostgresLeaseManager({ pool });
    const taskId = 'task_lease_hb';

    const lease = await leases.acquire(taskId, 60_000);
    const renewed = await leases.heartbeat(lease, 120_000);
    expect(new Date(renewed.expiresAt).getTime()).toBeGreaterThan(
      new Date(lease.expiresAt).getTime(),
    );

    await leases.release(lease);
    const { rows } = await pool.query(
      'select 1 from worker_leases where job_id = $1',
      [taskId],
    );
    expect(rows).toHaveLength(0);
    await expect(leases.assertCurrent(lease)).rejects.toThrow(/stale lease/);
    await leases.close();
  });

  it('shares fencing state across manager instances', async () => {
    const a = createPostgresLeaseManager({ pool, workerId: 'worker_a' });
    const b = createPostgresLeaseManager({ pool, workerId: 'worker_b' });
    const taskId = 'task_lease_shared';

    const leaseA = await a.acquire(taskId, 60_000);
    const leaseB = await b.acquire(taskId, 60_000);
    expect(leaseB.fencingToken).toBe(leaseA.fencingToken + 1);
    await expect(a.assertCurrent(leaseA)).rejects.toThrow(/stale lease/);

    await b.release(leaseB);
    await a.close();
    await b.close();
  });
});
