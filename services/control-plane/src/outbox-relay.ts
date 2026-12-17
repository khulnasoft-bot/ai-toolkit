import { Pool, type PoolConfig } from 'pg';
import type { EventEnvelope } from '@ai-toolkit/platform-contracts';

/**
 * Consumer of the transactional outbox (`outbox_events` table, populated by
 * the Postgres task store inside the same transaction as task state). The
 * transport receives each unpublished event; `published_at` is marked only
 * after a successful publish, so delivery is at-least-once — consumers must
 * be idempotent. Run a single relay instance per outbox (or rely on
 * consumer idempotency for duplicates across instances).
 */
export interface EventTransport {
  publish(event: EventEnvelope): Promise<void>;
}

export interface OutboxRelayOptions {
  pool?: Pool;
  connectionString?: string;
  poolConfig?: PoolConfig;
  transport: EventTransport;
  /** Poll interval when `start()`ed. Default 1000ms. */
  intervalMs?: number;
  /** Max events per drain. Default 100. */
  batchSize?: number;
}

export interface OutboxRelay {
  /** Deliver one batch of unpublished events; returns the delivered count. */
  drain(): Promise<number>;
  start(): void;
  stop(): void;
  close(): Promise<void>;
}

export function createOutboxRelay(options: OutboxRelayOptions): OutboxRelay {
  const ownsPool = !options.pool;
  const pool =
    options.pool ??
    new Pool({
      connectionString: options.connectionString,
      ...options.poolConfig,
    });
  const batchSize = options.batchSize ?? 100;
  let timer: NodeJS.Timeout | undefined;

  return {
    async drain() {
      const res = await pool.query<{
        id: string;
        payload_json: EventEnvelope;
      }>(
        `select id, payload_json from outbox_events
         where published_at is null
         order by created_at asc, id asc
         limit $1`,
        [batchSize],
      );
      let delivered = 0;
      for (const row of res.rows) {
        await options.transport.publish(row.payload_json);
        await pool.query(
          `update outbox_events set published_at = now()
           where id = $1 and published_at is null`,
          [row.id],
        );
        delivered += 1;
      }
      return delivered;
    },

    start() {
      if (timer) return;
      timer = setInterval(() => {
        void this.drain().catch(() => {
          // Transport or database failure — rows stay unpublished and are
          // retried on the next tick.
        });
      }, options.intervalMs ?? 1000);
      timer.unref?.();
    },

    stop() {
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
    },

    async close() {
      this.stop();
      if (ownsPool) await pool.end();
    },
  };
}
