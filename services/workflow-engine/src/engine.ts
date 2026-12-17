import { Pool, type PoolConfig } from 'pg';
import { createId } from '@ai-toolkit/platform-contracts';
import {
  HandlerVersionMissingError,
  validateWorkflowManifest,
  type StepHandler,
  type StepHandlerContext,
  type StepHandlerRegistry,
  type StepRetryPolicy,
  type WorkflowManifest,
  type WorkflowRun,
  type WorkflowRunStatus,
} from '@ai-toolkit/platform-workflow';

export interface PostgresWorkflowEngineOptions {
  pool?: Pool;
  connectionString?: string;
  poolConfig?: PoolConfig;
  registry: StepHandlerRegistry;
  workerId?: string;
  now?: () => Date;
  defaults?: {
    /** Per-step timeout when the descriptor doesn't set one. */
    stepTimeoutMs?: number;
    /** Run lease TTL; heartbeated while a step executes. */
    claimTtlMs?: number;
    /** Lease heartbeat interval during step execution. */
    heartbeatMs?: number;
    /** How often drive() polls for cancellation. */
    cancelPollMs?: number;
    /** Injectable sleep for retry backoff (tests pass a no-op). */
    sleep?: (ms: number) => Promise<void>;
  };
}

interface RunRow {
  id: string;
  task_id: string | null;
  workflow_id: string;
  status: string;
  cursor: number;
  manifest_json: WorkflowManifest;
  input_json: unknown;
  output_json: unknown;
  error_json: { code: string; message: string } | null;
  cancel_requested: boolean;
  fencing_token: string;
  lease_owner: string | null;
  created_at: Date;
  updated_at: Date;
}

interface StepRow {
  id: string;
  step_key: string;
  status: string;
  attempt: number;
  input_json: unknown;
  output_json: unknown;
  error_json: { code: string; message: string } | null;
  fencing_token: string;
}

const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const DEFAULT_STEP_TIMEOUT_MS = 120_000;
const DEFAULT_CLAIM_TTL_MS = 30_000;
const DEFAULT_HEARTBEAT_MS = 10_000;
const DEFAULT_CANCEL_POLL_MS = 250;

function toRun(row: RunRow): WorkflowRun {
  return {
    runId: row.id,
    workflowId: row.workflow_id,
    status: row.status as WorkflowRunStatus,
    cursor: row.cursor,
    result: row.output_json ?? undefined,
    error: row.error_json ?? undefined,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function jsonb(value: unknown): string {
  return JSON.stringify(value ?? null);
}

function errorJson(err: unknown): { code: string; message: string } {
  if (err instanceof HandlerVersionMissingError) {
    return { code: 'handler_version_missing', message: err.message };
  }
  return {
    code: 'step_failed',
    message: err instanceof Error ? err.message : String(err),
  };
}

function backoffMs(policy: StepRetryPolicy | undefined, attempt: number) {
  const b = policy?.backoffMs;
  if (b === undefined) return 0;
  return typeof b === 'function' ? b(attempt) : b;
}

/**
 * Postgres-backed durable workflow engine
 * (architecture/specs/postgres-workflow-engine.md). Re-execution semantics:
 * completed steps are memoized via `output_json` and never re-run; a step
 * interrupted mid-flight is retried as a new fenced attempt. Requires
 * migration 0005.
 */
export function createPostgresWorkflowEngine(
  options: PostgresWorkflowEngineOptions,
) {
  const ownsPool = !options.pool;
  const pool =
    options.pool ??
    new Pool({
      connectionString: options.connectionString,
      ...options.poolConfig,
    });
  const workerId = options.workerId ?? `wfworker_${createId('lease')}`;
  const registry = options.registry;
  const defaults = options.defaults ?? {};
  const stepTimeoutMs = defaults.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const claimTtlMs = defaults.claimTtlMs ?? DEFAULT_CLAIM_TTL_MS;
  const heartbeatMs = defaults.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const cancelPollMs = defaults.cancelPollMs ?? DEFAULT_CANCEL_POLL_MS;
  const sleep =
    defaults.sleep ?? ((ms: number) => new Promise(r => setTimeout(r, ms)));

  /** Lease fields this engine instance currently holds: runId → fencing. */
  const heldLeases = new Map<string, number>();

  async function getRun(runId: string): Promise<RunRow | undefined> {
    const res = await pool.query<RunRow>(
      'select * from task_runs where id = $1',
      [runId],
    );
    return res.rows[0];
  }

  async function getSteps(runId: string): Promise<Map<string, StepRow>> {
    const res = await pool.query<StepRow>(
      'select id, step_key, status, attempt, input_json, output_json, error_json, fencing_token from task_steps where task_run_id = $1',
      [runId],
    );
    return new Map(res.rows.map(r => [r.step_key, r]));
  }

  /** Fencing check: throws if this engine no longer holds the run lease. */
  async function assertRunLease(run: RunRow): Promise<void> {
    const held = heldLeases.get(run.id);
    if (held === undefined || Number(run.fencing_token) !== held) {
      throw new Error(`stale fencing token for workflow run ${run.id}`);
    }
    const res = await pool.query<{ ok: boolean }>(
      `select (lease_owner = $2 and lease_expires_at > now()) as ok
       from task_runs where id = $1`,
      [run.id, workerId],
    );
    if (!res.rows[0]?.ok) {
      throw new Error(`lease lost for workflow run ${run.id}`);
    }
  }

  /**
   * Terminal/step writes are fenced: they only apply while this engine still
   * owns the run lease, so a zombie executor cannot overwrite a run that was
   * reclaimed and finished by another worker.
   */
  async function finishRun(
    run: RunRow,
    status: 'completed' | 'failed' | 'cancelled',
    fields: { output?: unknown; error?: { code: string; message: string } },
  ): Promise<void> {
    await pool.query(
      `update task_runs
       set status = $2,
           output_json = coalesce($4, output_json),
           error_json = coalesce($5, error_json),
           finished_at = now(),
           updated_at = now(),
           lease_owner = null,
           lease_expires_at = null
       where id = $1 and lease_owner = $3 and fencing_token = $6`,
      [
        run.id,
        status,
        workerId,
        fields.output !== undefined ? jsonb(fields.output) : null,
        fields.error ? jsonb(fields.error) : null,
        run.fencing_token,
      ],
    );
    heldLeases.delete(run.id);
  }

  /**
   * Drive a run this engine has claimed to a terminal state (or until a
   * retry backoff elapses — the run stays leased and claimable again).
   */
  async function drive(run: RunRow): Promise<WorkflowRun> {
    const manifest = run.manifest_json;
    const steps = await getSteps(run.id);
    const controller = new AbortController();

    // Cancellation poll: observes cancel_requested and aborts in-flight work.
    const cancelPoll = setInterval(() => {
      void pool
        .query<{ cancel_requested: boolean }>(
          'select cancel_requested from task_runs where id = $1',
          [run.id],
        )
        .then(res => {
          if (res.rows[0]?.cancel_requested) controller.abort();
        })
        .catch(() => undefined);
    }, cancelPollMs);
    cancelPoll.unref?.();

    // Lease heartbeat while steps execute.
    const heartbeat =
      heartbeatMs > 0
        ? setInterval(() => {
            void pool
              .query(
                `update task_runs
                 set lease_expires_at = now() + make_interval(secs => $3::float8 / 1000)
                 where id = $1 and lease_owner = $2 and fencing_token = $4`,
                [run.id, workerId, claimTtlMs, run.fencing_token],
              )
              .then(res => {
                if (res.rowCount === 0) controller.abort();
              })
              .catch(() => undefined);
          }, heartbeatMs)
        : undefined;
    heartbeat?.unref?.();

    try {
      /** Mark an attempt row failed and return the step to 'pending'. */
      const failAttempt = async (
        attemptId: string,
        attempt: number,
        error: { code: string; message: string },
        stepRowId: string,
      ) => {
        await pool.query(
          `update workflow_step_attempts
           set status = 'failed', error_json = $3, finished_at = now()
           where id = $1 and attempt = $2`,
          [attemptId, attempt, jsonb(error)],
        );
        // Return the step to 'pending' so the next attempt (or another
        // executor after backoff) can claim it immediately. lease_owner
        // is retained so failStepAndRun's fencing still matches.
        await pool.query(
          `update task_steps
           set status = 'pending', lease_expires_at = null
           where id = $1`,
          [stepRowId],
        );
      };

      let input: unknown = run.input_json;

      for (let i = run.cursor; i < manifest.steps.length; i++) {
        const desc = manifest.steps[i];
        const row = steps.get(desc.stepKey);
        if (!row) {
          // Manifest/step row divergence — fail closed.
          await failStepAndRun(run, desc.stepKey, {
            code: 'step_row_missing',
            message: `no task_steps row for ${desc.stepKey}`,
          });
          return toRun((await getRun(run.id))!);
        }

        // Memoized replay: completed steps are never re-executed.
        if (row.status === 'completed') {
          input = row.output_json;
          continue;
        }
        if (row.status === 'skipped') continue;

        // Cancellation boundary.
        if (controller.signal.aborted) break;
        if (row.status === 'failed') {
          // A prior drive recorded a terminal step failure — fail the run
          // rather than stalling on an unclaimable step.
          await failStepAndRun(
            run,
            desc.stepKey,
            row.error_json ?? { code: 'step_failed', message: 'step failed' },
          );
          return toRun((await getRun(run.id))!);
        }

        await assertRunLease(run);

        let handler: StepHandler;
        try {
          handler = registry.get(desc.handlerId, desc.handlerVersion);
        } catch (err) {
          // Missing handler version — fail closed, never substitute.
          await failStepAndRun(run, desc.stepKey, errorJson(err));
          return toRun((await getRun(run.id))!);
        }
        const policy = desc.retry;
        const maxAttempts = policy?.maxAttempts ?? 1;

        // Attempts already exhausted by crashed/reclaimed executions —
        // fail rather than loop forever.
        if (row.attempt >= maxAttempts) {
          await failStepAndRun(
            run,
            desc.stepKey,
            row.error_json ?? {
              code: 'attempts_exhausted',
              message: `step ${desc.stepKey} exhausted ${maxAttempts} attempt(s)`,
            },
          );
          return toRun((await getRun(run.id))!);
        }
        const timeout = desc.timeoutMs ?? stepTimeoutMs;

        let stepOutput: unknown;
        let committed = false;
        let lastError: { code: string; message: string } | undefined;

        for (let attempt = row.attempt + 1; attempt <= maxAttempts; attempt++) {
          if (controller.signal.aborted) break;

          // Atomic step claim: pending, or running with an expired lease
          // (crashed attempt — reclaimed with attempt+1).
          const claim = await pool.query<StepRow>(
            `update task_steps
             set status = 'running',
                 attempt = $2,
                 lease_owner = $3,
                 lease_expires_at = now() + make_interval(secs => $4::float8 / 1000),
                 fencing_token = fencing_token + 1,
                 started_at = now(),
                 input_json = $5,
                 error_json = null
             where id = $1
               and (status = 'pending'
                    or (status = 'running' and lease_expires_at < now()))
             returning id, step_key, status, attempt, input_json, output_json,
                       error_json, fencing_token`,
            [row.id, attempt, workerId, claimTtlMs, jsonb(input)],
          );
          const claimed = claim.rows[0];
          if (!claimed) break; // another executor owns the step

          const attemptId = createId('stepatt');
          await pool.query(
            `insert into workflow_step_attempts
               (id, task_step_id, attempt, status, worker_id, fencing_token)
             values ($1, $2, $3, 'running', $4, $5)`,
            [attemptId, row.id, attempt, workerId, claimed.fencing_token],
          );

          const ctx: StepHandlerContext = {
            runId: run.id,
            stepId: row.id,
            stepKey: desc.stepKey,
            attempt,
            signal: controller.signal,
            deadlineAt: Date.now() + timeout,
          };

          try {
            stepOutput = await runHandlerWithTimeout(
              handler,
              input,
              ctx,
              timeout,
            );
          } catch (err) {
            lastError = errorJson(err);
            const retryable = policy?.retryable
              ? policy.retryable(err)
              : !(err instanceof HandlerVersionMissingError);
            await failAttempt(attemptId, attempt, lastError, row.id);
            if (
              retryable &&
              attempt < maxAttempts &&
              !controller.signal.aborted
            ) {
              const delay = backoffMs(policy, attempt);
              if (delay > 0) await sleep(delay);
              continue;
            }
            break;
          }

          if (controller.signal.aborted) {
            // Cancelled while the handler was in flight — record the
            // attempt as cancelled and leave the step pending so the
            // post-loop skip pass marks it 'skipped'.
            await failAttempt(
              attemptId,
              attempt,
              { code: 'cancelled', message: 'run cancelled' },
              row.id,
            );
            break;
          }

          // Re-check the run lease before committing side effects: a
          // zombie executor that lost the run lease must not record results.
          await assertRunLease(run);

          // Commit completion: CAS on the attempt's fencing token — only
          // the attempt holder can record the result.
          const done = await pool.query(
            `update task_steps
             set status = 'completed',
                 output_json = $3,
                 finished_at = now(),
                 lease_owner = null,
                 lease_expires_at = null
             where id = $1 and fencing_token = $2 and status = 'running'`,
            [row.id, claimed.fencing_token, jsonb(stepOutput)],
          );
          await pool.query(
            `update workflow_step_attempts
             set status = 'completed', finished_at = now()
             where id = $1 and attempt = $2`,
            [attemptId, attempt],
          );
          if (done.rowCount === 1) {
            committed = true;
            input = stepOutput;
            await pool.query(
              `update task_runs set cursor = $2, updated_at = now()
               where id = $1 and lease_owner = $3 and fencing_token = $4`,
              [run.id, i + 1, workerId, run.fencing_token],
            );
            break;
          }
          // Lost the fencing race — treat as failed attempt, do not retry
          // silently; the new owner will drive the step.
          lastError = {
            code: 'fencing_lost',
            message: `step ${desc.stepKey} fencing token superseded`,
          };
          break;
        }

        if (!committed) {
          if (controller.signal.aborted) break;
          if (lastError) {
            await failStepAndRun(run, desc.stepKey, lastError);
            return toRun((await getRun(run.id))!);
          }
          // Step claim failed (owned elsewhere) — stop driving; the owner
          // or a later claim continues.
          return toRun((await getRun(run.id))!);
        }
      }

      // Post-loop: cancelled, failed mid-step, or all steps committed.
      const fresh = (await getRun(run.id))!;
      if (controller.signal.aborted || fresh.cancel_requested) {
        await pool.query(
          `update task_steps set status = 'skipped', updated_at = now()
           where task_run_id = $1 and status = 'pending'`,
          [run.id],
        );
        await finishRun(run, 'cancelled', {});
      } else {
        const remaining = await pool.query<{ n: string }>(
          `select count(*)::text as n from task_steps
           where task_run_id = $1 and status in ('pending','running')`,
          [run.id],
        );
        if (Number(remaining.rows[0]?.n ?? 0) === 0) {
          await finishRun(run, 'completed', { output: input });
        } else {
          // Incomplete but not cancelled/failed — release the lease for
          // reclaim (fenced so a stale executor can't expire a new owner's).
          await pool.query(
            `update task_runs set lease_expires_at = now() - interval '1 second', updated_at = now()
             where id = $1 and lease_owner = $2 and fencing_token = $3`,
            [run.id, workerId, run.fencing_token],
          );
          heldLeases.delete(run.id);
        }
      }
      return toRun((await getRun(run.id))!);
    } catch (err) {
      // Lease loss is expected under contention/crash recovery — return the
      // current projection instead of surfacing it as a drive failure.
      if (
        err instanceof Error &&
        (err.message.startsWith('stale fencing token') ||
          err.message.startsWith('lease lost'))
      ) {
        return toRun((await getRun(run.id))!);
      }
      throw err;
    } finally {
      clearInterval(cancelPoll);
      if (heartbeat) clearInterval(heartbeat);
    }
  }

  async function failStepAndRun(
    run: RunRow,
    stepKey: string,
    error: { code: string; message: string },
  ): Promise<void> {
    await pool.query(
      `update task_steps set status = 'failed', error_json = $3,
         finished_at = now(), lease_owner = null, lease_expires_at = null
       where task_run_id = $1 and step_key = $2
         and lease_owner = $4`,
      [run.id, stepKey, jsonb(error), workerId],
    );
    await finishRun(run, 'failed', { error });
  }

  /** Claim a specific run if it is runnable; returns the claim row. */
  async function claimRun(runId: string): Promise<RunRow | undefined> {
    const res = await pool.query<RunRow>(
      `update task_runs
       set lease_owner = $2,
           lease_expires_at = now() + make_interval(secs => $3::float8 / 1000),
           fencing_token = fencing_token + 1,
           status = 'running',
           started_at = coalesce(started_at, now()),
           updated_at = now()
       where id = $1
         and status in ('pending','running','waiting')
         and (lease_expires_at is null or lease_expires_at < now())
         and cancel_requested = false
       returning *`,
      [runId, workerId, claimTtlMs],
    );
    const row = res.rows[0];
    if (row) heldLeases.set(row.id, Number(row.fencing_token));
    return row;
  }

  return {
    /**
     * Persist a manifest + input as a pending run with one pending step row
     * per manifest step, atomically. Returns the WorkflowRun projection.
     */
    async start(
      manifest: WorkflowManifest,
      input: unknown,
      opts: { taskId: string; runId?: string },
    ): Promise<WorkflowRun> {
      validateWorkflowManifest(manifest);
      const runId = opts.runId ?? createId('run');
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query(
          `insert into task_runs
             (id, task_id, workflow_id, status, workflow_version,
              manifest_json, input_json, cursor)
           values ($1, $2, $3, 'pending', $4, $5, $6, 0)`,
          [
            runId,
            opts.taskId,
            manifest.workflowId,
            manifest.version,
            JSON.stringify(manifest),
            JSON.stringify(input ?? null),
          ],
        );
        for (const desc of manifest.steps) {
          await client.query(
            `insert into task_steps (id, task_run_id, step_key, status)
             values ($1, $2, $3, 'pending')`,
            [createId('step'), runId, desc.stepKey],
          );
        }
        await client.query('commit');
      } catch (err) {
        await client.query('rollback').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
      return toRun((await getRun(runId))!);
    },

    async get(runId: string): Promise<WorkflowRun | undefined> {
      const row = await getRun(runId);
      return row ? toRun(row) : undefined;
    },

    /** Claim the oldest runnable run and drive it. */
    async claimAndDrive(): Promise<WorkflowRun | undefined> {
      const res = await pool.query<RunRow>(
        `with cand as (
           select id from task_runs
           where status in ('pending','running','waiting')
             and (lease_expires_at is null or lease_expires_at < now())
             and cancel_requested = false
           order by created_at asc
           limit 1
           for update skip locked
         )
         update task_runs r
         set lease_owner = $1,
             lease_expires_at = now() + make_interval(secs => $2::float8 / 1000),
             fencing_token = r.fencing_token + 1,
             status = 'running',
             started_at = coalesce(r.started_at, now()),
             updated_at = now()
         from cand
         where r.id = cand.id
         returning r.*`,
        [workerId, claimTtlMs],
      );
      const row = res.rows[0];
      if (!row) return undefined;
      heldLeases.set(row.id, Number(row.fencing_token));
      return drive(row);
    },

    /** Claim a specific run (e.g. resume after restart) and drive it. */
    async resume(runId: string): Promise<WorkflowRun> {
      const row = await claimRun(runId);
      if (!row) {
        const existing = await getRun(runId);
        if (!existing) throw new Error(`unknown workflow run ${runId}`);
        return toRun(existing);
      }
      return drive(row);
    },

    /** Drive a run this engine has claimed (or claim it if unowned). */
    async drive(runId: string): Promise<WorkflowRun> {
      const existing = await getRun(runId);
      if (!existing) throw new Error(`unknown workflow run ${runId}`);
      if (TERMINAL.has(existing.status)) return toRun(existing);
      if (!heldLeases.has(runId)) {
        const claimed = await claimRun(runId);
        if (!claimed) return toRun((await getRun(runId))!);
        return drive(claimed);
      }
      return drive(existing);
    },

    /** Cooperative cancellation: observed at the next step boundary. */
    async requestCancel(runId: string): Promise<void> {
      await pool.query(
        `update task_runs set cancel_requested = true, updated_at = now()
         where id = $1`,
        [runId],
      );
    },

    async cancel(runId: string): Promise<WorkflowRun> {
      await this.requestCancel(runId);
      const row = await getRun(runId);
      if (!row) throw new Error(`unknown workflow run ${runId}`);
      if (TERMINAL.has(row.status)) return toRun(row);
      // If we hold the lease, drive to observe cancellation promptly.
      if (heldLeases.has(runId)) return drive(row);
      return toRun(row);
    },

    async close() {
      if (ownsPool) await pool.end();
    },
  };
}

export type PostgresWorkflowEngine = ReturnType<
  typeof createPostgresWorkflowEngine
>;

/** Helper kept private: run a handler under a soft deadline. */
async function runHandlerWithTimeout<I, O>(
  handler: StepHandler<I, O>,
  input: I,
  ctx: StepHandlerContext,
  timeoutMs: number,
): Promise<O> {
  if (timeoutMs <= 0) return handler.run(input, ctx);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      handler.run(input, ctx),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`step ${ctx.stepKey} timed out`)),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
