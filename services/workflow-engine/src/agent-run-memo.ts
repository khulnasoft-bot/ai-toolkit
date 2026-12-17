import { Pool, type PoolConfig } from 'pg';
import { createId } from '@ai-toolkit/platform-contracts';

/**
 * Postgres-backed memo store over `agent_runs.idempotency_key`
 * (migration 0005): a completed agent assignment is recorded once and
 * replayed verbatim when a workflow step is re-executed after a crash or
 * retry, so recovery never re-calls the model for finished work.
 */
export interface AgentRunMemo {
  /** Returns the stored outcome for a completed run, if any. */
  findCompleted(idempotencyKey: string): Promise<unknown | undefined>;
  /** Records a completed outcome; idempotent on idempotency_key. */
  recordCompleted(
    idempotencyKey: string,
    outcome: unknown,
    meta?: { taskStepId?: string; role?: string; modelRef?: string },
  ): Promise<void>;
}

export function createPostgresAgentRunMemo(options: {
  pool?: Pool;
  connectionString?: string;
  poolConfig?: PoolConfig;
}): AgentRunMemo & { close(): Promise<void> } {
  const ownsPool = !options.pool;
  const pool =
    options.pool ??
    new Pool({
      connectionString: options.connectionString,
      ...options.poolConfig,
    });

  return {
    async findCompleted(idempotencyKey) {
      const res = await pool.query<{ output_json: unknown }>(
        `select output_json from agent_runs
         where idempotency_key = $1 and status = 'completed'`,
        [idempotencyKey],
      );
      return res.rows[0]?.output_json;
    },

    async recordCompleted(idempotencyKey, outcome, meta = {}) {
      // Insert-or-ignore: the partial unique index on idempotency_key makes
      // concurrent recorders safe; the first writer wins.
      await pool.query(
        `insert into agent_runs
           (id, task_step_id, role, model_ref, status, idempotency_key,
            output_json, finished_at)
         values ($1, $2, $3, $4, 'completed', $5, $6, now())
         on conflict do nothing`,
        [
          createId('agent'),
          meta.taskStepId ?? null,
          meta.role ?? 'agent',
          meta.modelRef ?? null,
          idempotencyKey,
          JSON.stringify(outcome ?? null),
        ],
      );
    },

    async close() {
      if (ownsPool) await pool.end();
    },
  };
}
