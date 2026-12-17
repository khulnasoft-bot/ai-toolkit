import { Pool } from 'pg';
import { createId } from '@ai-toolkit/platform-contracts';
import type { LeaseManager, WorkerLease } from './worker';

interface LeaseRow {
  id: string;
  fencing_token: string;
  expires_at: Date;
}

function toLease(row: LeaseRow, taskId: string): WorkerLease {
  return {
    leaseId: row.id,
    fencingToken: Number(row.fencing_token),
    taskId,
    expiresAt: row.expires_at.toISOString(),
  };
}

/**
 * Postgres-backed lease manager. One `worker_leases` row per job; acquire
 * upserts and increments the fencing token atomically, so a stale holder's
 * heartbeat/assertCurrent fails after any takeover. Requires migration
 * 0003 (`worker_leases_job_uidx` unique index on `job_id`).
 */
export function createPostgresLeaseManager(options: {
  pool?: Pool;
  connectionString?: string;
  workerId?: string;
  now?: () => Date;
}): LeaseManager & { close(): Promise<void> } {
  const pool =
    options.pool ??
    new Pool({
      connectionString: options.connectionString,
      max: 4,
    });
  const ownsPool = !options.pool;
  const workerId = options.workerId ?? `worker_${createId('lease')}`;
  const now = options.now ?? (() => new Date());

  const stale = (taskId: string) => new Error(`stale lease for task ${taskId}`);

  return {
    async acquire(taskId, ttlMs = 60_000) {
      const leaseId = createId('lease');
      const expiresAt = new Date(now().getTime() + ttlMs);
      const { rows } = await pool.query<LeaseRow>(
        `insert into worker_leases (id, worker_id, job_id, fencing_token, expires_at)
         values ($1, $2, $3, 1, $4)
         on conflict (job_id) do update set
           id = excluded.id,
           worker_id = excluded.worker_id,
           fencing_token = worker_leases.fencing_token + 1,
           expires_at = excluded.expires_at
         returning id, fencing_token, expires_at`,
        [leaseId, workerId, taskId, expiresAt],
      );
      return toLease(rows[0], taskId);
    },

    async heartbeat(lease, ttlMs = 60_000) {
      const expiresAt = new Date(now().getTime() + ttlMs);
      const { rows } = await pool.query<LeaseRow>(
        `update worker_leases set expires_at = $3
         where id = $1 and fencing_token = $2 and expires_at > now()
         returning id, fencing_token, expires_at`,
        [lease.leaseId, lease.fencingToken, expiresAt],
      );
      if (rows.length === 0) throw stale(lease.taskId);
      return toLease(rows[0], lease.taskId);
    },

    async assertCurrent(lease) {
      const { rows } = await pool.query<LeaseRow>(
        `select id, fencing_token, expires_at from worker_leases
         where id = $1 and fencing_token = $2 and expires_at > now()`,
        [lease.leaseId, lease.fencingToken],
      );
      if (rows.length === 0) throw stale(lease.taskId);
    },

    async release(lease) {
      await pool.query(
        `delete from worker_leases where id = $1 and fencing_token = $2`,
        [lease.leaseId, lease.fencingToken],
      );
    },

    async close() {
      if (ownsPool) await pool.end();
    },
  };
}
