import { Pool, type PoolConfig } from 'pg';
import type { ReplayProtectionPort } from './types';

export interface PostgresReplayProtectionOptions {
  connectionString?: string;
  poolConfig?: PoolConfig;
  /** Inject an existing pool (caller retains ownership of close()). */
  pool?: Pool;
}

export interface PostgresReplayProtection extends ReplayProtectionPort {
  close(): Promise<void>;
}

/**
 * Postgres-backed ReplayProtectionPort (blueprint `08`: durable business
 * records). Reservations are rows keyed by (kind, ref_id); the primary key
 * makes `reserve*` atomic across processes — a manifest or approval can
 * authorize at most one publication. `releaseReservation` only frees
 * incomplete publications, so completed reservations are permanent.
 * Requires migration 0004.
 */
export function createPostgresReplayProtection(
  options: PostgresReplayProtectionOptions,
): PostgresReplayProtection {
  const ownsPool = !options.pool;
  const pool =
    options.pool ??
    new Pool({
      connectionString: options.connectionString,
      ...options.poolConfig,
    });

  async function reserve(
    kind: 'manifest' | 'approval',
    refId: string,
    publicationId: string,
  ): Promise<boolean> {
    const res = await pool.query(
      `insert into publication_reservations (publication_id, kind, ref_id)
       values ($1, $2, $3)
       on conflict (kind, ref_id) do nothing`,
      [publicationId, kind, refId],
    );
    return res.rowCount === 1;
  }

  return {
    reserveManifest: (manifestId, publicationId) =>
      reserve('manifest', manifestId, publicationId),
    reserveApproval: (approvalId, publicationId) =>
      reserve('approval', approvalId, publicationId),

    async completePublication(publicationId) {
      await pool.query(
        `update publication_reservations set completed = true
         where publication_id = $1`,
        [publicationId],
      );
    },

    async releaseReservation(publicationId) {
      await pool.query(
        `delete from publication_reservations
         where publication_id = $1 and completed = false`,
        [publicationId],
      );
    },

    async close() {
      if (ownsPool) await pool.end();
    },
  };
}
