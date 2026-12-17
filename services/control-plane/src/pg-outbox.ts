import { Pool, type PoolConfig } from 'pg';
import type { EventEnvelope } from '@ai-toolkit/platform-contracts';

export interface PostgresOutboxOptions {
  pool?: Pool;
  connectionString?: string;
  poolConfig?: PoolConfig;
}

/**
 * Generic producer-side outbox writer for non-task aggregates. Events are
 * inserted into `outbox_events` so the existing `createOutboxRelay` delivers
 * them at-least-once. Use this when an event originates outside the task
 * store transaction (e.g. verification/publication services emitting their
 * own aggregate events). For task-aggregate state changes prefer
 * `TaskStore.saveWithEvents` / `insertWithEvents` so state + event commit
 * atomically.
 */
export function createPostgresOutbox(options: PostgresOutboxOptions) {
  const ownsPool = !options.pool;
  const pool =
    options.pool ??
    new Pool({
      connectionString: options.connectionString,
      ...options.poolConfig,
    });

  return {
    async append(events: EventEnvelope[]): Promise<void> {
      if (events.length === 0) return;
      const client = await pool.connect();
      try {
        await client.query('begin');
        for (const event of events) {
          await client.query(
            `insert into outbox_events (id, aggregate_type, aggregate_id, event_type, payload_json)
             values ($1, $2, $3, $4, $5)
             on conflict (id) do nothing`,
            [
              event.eventId,
              event.aggregateType,
              event.aggregateId,
              event.eventType,
              JSON.stringify(event),
            ],
          );
        }
        await client.query('commit');
      } catch (err) {
        await client.query('rollback').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    async close(): Promise<void> {
      if (ownsPool) await pool.end();
    },
  };
}
