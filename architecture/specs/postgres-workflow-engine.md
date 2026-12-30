# Postgres-Backed Workflow Engine — Implementation Specification

**Status:** Proposed (P0 design deliverable)
**Decision:** Postgres-backed re-execution with versioned workflow definitions
and step handlers. Temporal remains a future migration option; no abstraction
is introduced for two orchestration engines.
**Serves:** roadmap Phase 2 exit criteria — durable single-agent execution;
`08-data-and-events.md`, `03-agent-and-workflow-runtime.md`.

---

## 1. Execution semantics

The durable engine replaces `createInMemoryWorkflowEngine`
(`packages/platform/workflow`) behind the same `WorkflowEngine` port. The
in-memory engine executes closure-based `WorkflowStep.run` functions; those
cannot be persisted, so the durable engine switches to **re-execution with
memoized completion**:

- A workflow run is a row (`task_runs`) pinning a **manifest**
  (`workflowId@version`) and its input payload.
- Each step is a row (`task_steps`) that progresses
  `pending → running → completed | failed`.
- The executor walks steps in manifest order from `cursor`. A step with a
  persisted `output_json` is **never re-executed** — its output is replayed
  as the next step's input.
- A step interrupted mid-flight (process crash, lease loss) is **retried as a
  new attempt** (`attempt` increments). Step handlers must therefore be safe
  to re-run: at-least-once execution, exactly-once _completion recording_.
- All state transitions are single-statement conditional updates (compare-
  and-swap on status/attempt) so concurrent executors cannot double-commit a
  step.

### Determinism and versioning rules

1. **Manifests are immutable.** `workflowId@version` maps to a fixed ordered
   step list. A run pins its manifest version at `start()`; it never migrates
   mid-run. Resume after deploy uses the _stored_ manifest, resolved through
   the handler registry — a missing handler version fails the run closed.
2. **Handlers are registered, not embedded.** `StepHandler` is a named,
   versioned function looked up by `(handlerId, version)` in a
   `StepHandlerRegistry`. The manifest stores only references, so run rows
   are fully serializable.
3. **Step inputs are derived, not stored twice.** `task_steps.input_json`
   stores the resolved input snapshot for audit/debugging; the executor
   recomputes it deterministically as `output_json` of the previous step
   (first step uses `run.input_json`). Handlers must be deterministic in
   _control flow_: same input + same external state → same step boundaries.
   Side effects inside a step (model calls, tool calls, workspace writes)
   are allowed but must be internally idempotent or checkpointed — see §7.
4. **Version skew fails closed.** If the registry lacks
   `(handlerId, version)` pinned by a stored run, the run fails with
   `handler_version_missing` rather than silently substituting.

---

## 2. Schema — migration `0005_workflow_engine.sql`

`task_runs` and `task_steps` already exist (0001). This migration extends
them and adds a step-attempt audit table. All `add column` use
`if not exists` so the migration is re-runnable.

```sql
-- Run-level durable state
alter table task_runs
  add column if not exists workflow_version text,
  add column if not exists manifest_json jsonb,      -- resolved manifest snapshot
  add column if not exists input_json jsonb,
  add column if not exists output_json jsonb,        -- terminal result
  add column if not exists error_json jsonb,
  add column if not exists cursor integer not null default 0,
  add column if not exists lease_owner text,
  add column if not exists lease_expires_at timestamptz,
  add column if not exists fencing_token bigint not null default 0,
  add column if not exists cancel_requested boolean not null default false,
  add column if not exists started_at timestamptz,
  add column if not exists finished_at timestamptz;

create index if not exists task_runs_claim_idx
  on task_runs(status, lease_expires_at)
  where status in ('running', 'waiting');

-- Step-level durable state
alter table task_steps
  add column if not exists step_key text,            -- manifest stepKey (may differ from plan step id)
  add column if not exists attempt integer not null default 0,
  add column if not exists input_json jsonb,
  add column if not exists output_json jsonb,
  add column if not exists error_json jsonb,
  add column if not exists lease_owner text,
  add column if not exists lease_expires_at timestamptz,
  add column if not exists fencing_token bigint not null default 0,
  add column if not exists started_at timestamptz,
  add column if not exists finished_at timestamptz;

create unique index if not exists task_steps_run_key_uidx
  on task_steps(task_run_id, step_key);
create index if not exists task_steps_status_idx
  on task_steps(status, lease_expires_at);

-- Per-attempt audit: every execution attempt of a step, including retries
-- and crashed attempts that never finished.
create table if not exists workflow_step_attempts (
  id text primary key,
  task_step_id text not null references task_steps(id) on delete cascade,
  attempt integer not null,
  status text not null check (status in ('running','completed','failed')),
  error_json jsonb,
  worker_id text,
  fencing_token bigint not null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (task_step_id, attempt)
);
create index if not exists workflow_step_attempts_step_idx
  on workflow_step_attempts(task_step_id);
```

Notes:

- `step_key` is unique per run — a manifest step maps to exactly one
  `task_steps` row; retries increment `attempt`, never insert a second row.
- `task_steps.id` is the surrogate PK; `step_key` is the manifest identity.
- The existing `task_runs.status`/`attempt` columns are reused;
  `attempt` on `task_runs` counts whole-run retries (rare; see §6).
- `manifest_json` stores the resolved manifest (step list + handler refs)
  so resume does not depend on any registry-side definition storage.

---

## 3. TypeScript interfaces

### 3.1 `packages/platform/workflow` (port + serializable types, no I/O)

```ts
/** Serializable step reference stored in a manifest and run row. */
export interface WorkflowStepDescriptor {
  /** Stable identity within the manifest; unique per run. */
  stepKey: string;
  /** Registry lookup key for the executor. */
  handlerId: string;
  /** Handler version pinned for this manifest version. */
  handlerVersion: number;
  /** Per-step retry policy; defaults applied when absent. */
  retry?: StepRetryPolicy;
  /** Per-step timeout; defaults to run-level timeout. */
  timeoutMs?: number;
  /** Human-readable label for observability. */
  label?: string;
}

export interface WorkflowManifest {
  workflowId: string;
  /** Immutable version tag, e.g. 'task_execution_v1.0'. */
  version: string;
  steps: WorkflowStepDescriptor[];
}

export interface StepRetryPolicy {
  /** Total attempts including the first. Default 1 (no retry). */
  maxAttempts?: number;
  /** Delay before attempt n+1; may be a function of attempt number. */
  backoffMs?: number | ((attempt: number) => number);
  /** Classify an error as retryable; default: all errors retryable. */
  retryable?: (error: unknown) => boolean;
}

/** Registered, versioned step implementation. */
export interface StepHandler<I = unknown, O = unknown> {
  handlerId: string;
  version: number;
  run(input: I, ctx: StepHandlerContext): Promise<O>;
}

export interface StepHandlerContext {
  runId: string;
  stepId: string; // task_steps.id
  stepKey: string;
  attempt: number; // 1-based
  /** Aborted on run cancellation or executor shutdown. */
  signal: AbortSignal;
  /** Cooperative deadline (epoch ms); handlers should honor it. */
  deadlineAt?: number;
}

export interface StepHandlerRegistry {
  register<I, O>(handler: StepHandler<I, O>): void;
  /** Throws HandlerVersionMissingError when absent — fail closed. */
  get(handlerId: string, version: number): StepHandler;
}

export class HandlerVersionMissingError extends Error {
  constructor(handlerId: string, version: number) {
    super(`no handler ${handlerId}@${version} registered`);
    this.name = 'HandlerVersionMissingError';
  }
}
```

`WorkflowEngine` port is unchanged (`start/resume/cancel/get`), but the
durable implementation's `start` takes a `WorkflowManifest` plus a
`resolveStepInput` callback (see §4) instead of an inline impl object. The
in-memory engine remains for tests/dev behind the same port.

### 3.2 `services/workflow-engine` (new service, owns `pg`)

```ts
export interface DurableWorkflowEngineOptions {
  pool?: Pool;
  connectionString?: string;
  poolConfig?: PoolConfig;
  registry: StepHandlerRegistry;
  /** Lease manager for run claiming; reuse workflow-worker's port. */
  leases?: LeaseManagerLike;
  workerId?: string;
  now?: () => Date;
  /** Defaults: run-level step timeout, claim lease TTL. */
  defaults?: {
    stepTimeoutMs?: number;
    claimTtlMs?: number;
    /** Max wall-clock per drain pass before yielding. */
    drainBudgetMs?: number;
  };
}

export interface WorkflowEngine extends /* existing port */ {
  /** Begin executing a claimed run; returns when run reaches terminal state
   *  or the drain budget is exhausted (progress is durable either way). */
  drive(runId: string): Promise<WorkflowRun>;
  /** Claim and drive one runnable run; the worker's poll loop calls this. */
  claimAndDrive(): Promise<WorkflowRun | undefined>;
  /** Mark a run for cancellation; executor observes at next step boundary
   *  and via AbortSignal for the in-flight step. */
  requestCancel(runId: string): Promise<void>;
}
```

`LeaseManagerLike` is the async lease port already defined in
`services/workflow-worker` (`acquire/heartbeat/assertCurrent/release`);
`createPostgresLeaseManager` satisfies it with `job_id = runId`.

---

## 4. Engine internals

### 4.1 `start(manifest, input)`

1. `runId = createId('run')`; `INSERT task_runs` with `status='pending'`,
   `manifest_json`, `input_json`, `workflow_version`, `cursor=0`.
2. For each `WorkflowStepDescriptor`, `INSERT task_steps`
   (`step_key`, `status='pending'`, `input_json` resolved lazily — see 4.3)
   inside the same transaction.
3. Return the `WorkflowRun` projection immediately; execution is driven by
   `claimAndDrive()` (worker poll loop), not inline.

### 4.2 Claiming (`claimAndDrive`)

```sql
-- Atomic claim: pick oldest runnable run, take its lease.
update task_runs
set lease_owner = $worker, lease_expires_at = now() + $ttl,
    fencing_token = fencing_token + 1, status = 'running',
    started_at = coalesce(started_at, now())
where id = (
  select id from task_runs
  where status in ('pending','running','waiting')
    and (lease_expires_at is null or lease_expires_at < now())
    and not cancel_requested
  order by created_at asc
  limit 1
  for update skip locked
)
returning id, fencing_token, manifest_json, input_json, cursor;
```

- `for update skip locked` lets N engine processes share the table; each
  claims disjoint runs.
- Lease TTL (default 30s) is heartbeated by the executor during long steps
  via the existing `LeaseManager.heartbeat`.
- `assertCurrent` (fencing check) runs **before every step commit** — a
  zombie executor that lost its lease cannot persist results.

### 4.3 Step execution loop (`drive`)

```
for stepIndex in cursor .. manifest.steps.length-1:
  step = manifest.steps[stepIndex]
  row  = task_steps[runId, step.stepKey]

  if row.status == 'completed':           # memoized replay
      input = row.output_json; cursor++; continue

  if run.cancel_requested:                 # cancellation boundary
      mark remaining pending steps 'skipped'; run.status='cancelled'; return

  await leases.assertCurrent(runLease)     # fencing before side effects

  # Claim the step atomically:
  update task_steps set status='running', attempt=attempt+1,
       lease_owner=$w, lease_expires_at=now()+$ttl, fencing_token=fencing_token+1,
       started_at=now(), input_json=$resolvedInput
  where task_run_id=$run and step_key=$key
    and (status='pending' or (status='running' and lease_expires_at < now()))
  returning attempt, fencing_token
  # rowCount=0 → another executor owns it; abort drive (shouldn't happen
  # under run-level lease, kept as defense in depth)

  insert workflow_step_attempts (..., attempt, 'running')

  try:
      output = await handler.run(resolvedInput, ctx{attempt, signal, deadline})
      # commit: CAS on (status='running' AND fencing_token AND attempt)
      update task_steps set status='completed', output_json=$out,
           finished_at=now() where id=$step and fencing_token=$fence
      update workflow_step_attempts set status='completed', finished_at=now()
           where task_step_id=$step and attempt=$attempt
      update task_runs set cursor=$stepIndex+1 where id=$run and fencing_token=$runFence
      input = output
  catch err:
      classify → retryable? transient?
      if retryable and attempt < maxAttempts:
          update task_steps set status='pending', lease_expires_at=null  # release for backoff
          update workflow_step_attempts set status='failed', error_json, finished_at
          sleep(backoff(attempt))  # inside drive; run lease heartbeated meanwhile
          continue                  # loop re-claims same stepIndex
      else:
          update task_steps set status='failed', error_json
          update workflow_step_attempts ... 'failed'
          run.status='failed', error_json, finished_at=now()
          return

run.status='completed', output_json=input, finished_at=now()
```

Key properties:

- **Exactly-once completion recording:** the step `completed` write is a CAS
  on the step's fencing token; only the attempt holder can commit it.
- **At-least-once execution:** a crash between handler success and the
  commit replays the step on the next attempt — handlers must tolerate this
  (see §7).
- **Cursor is derived, not authoritative:** `task_runs.cursor` is a
  progress hint; truth is the per-step `status`/`output_json`. Recovery
  recomputes position from step rows, so a crash between step commit and
  cursor update is harmless.
- **`resolvedInput`:** `stepIndex == 0 → run.input_json`; else previous
  step's `output_json`. `task_steps.input_json` is written for audit only.

### 4.4 Recovery

No separate recovery service is required:

- **Executor restart:** new process calls `claimAndDrive()`; expired run
  leases are claimable (`lease_expires_at < now()`).
- **Stale step attempts:** a step left `running` with an expired step lease
  is reclaimed by the `or (status='running' and lease_expires_at < now())`
  branch with `attempt+1` and a new `workflow_step_attempts` row. The old
  attempt row stays `running` forever — it is the crash evidence; a sweeper
  (optional, §9 ops) may mark it `failed` with `error_json={code:'attempt_abandoned'}`.
- **`waiting` runs:** reserved for future durable timers/approvals (P4);
  claimed the same way when their wake condition is met.

### 4.5 Cancellation

- `requestCancel(runId)` sets `cancel_requested=true` (single UPDATE).
- The driving executor checks the flag at each step boundary _and_ wires an
  `AbortController` whose signal aborts when a poll observes the flag —
  in-flight handlers receive `ctx.signal`.
- On abort: in-flight step attempt is marked `failed`
  (`error.code='cancelled'`), remaining `pending` steps → `skipped`,
  run → `cancelled`. Partial outputs of completed steps are retained.

---

## 5. Worker integration

`services/workflow-worker` changes:

1. **Definition → manifest.** `executePlan` currently builds a closure-based
   `WorkflowDefinitionImpl` of `level_<i>` steps. It now builds a
   `WorkflowManifest`:

   ```ts
   const manifest: WorkflowManifest = {
     workflowId: 'task_execution_v1',
     version: '1.0',
     steps: levels.map((levelSteps, i) => ({
       stepKey: `level_${i}`,
       handlerId: 'plan_level_executor',
       handlerVersion: 1,
       timeoutMs: 120_000 * levelSteps.length,
     })),
   };
   ```

   `plan_level_executor` is a registered `StepHandler` that receives
   `{ plan, levelIndex, levelSteps }` as input (the manifest input carries
   the `PlanGraph`; the handler resolves its level from `stepKey`).

2. **Agent-step memoization inside the handler.** The level handler's inner
   `runStep` loop checks `agent_runs` (existing table) before invoking the
   model: a completed `agent_runs` row for `(task_step_id, role, attempt
scope)` replays its stored outcome instead of re-calling the model.
   This is what makes level-step retries cheap — only unfinished agent
   assignments re-execute. **Spec requirement:** `agent_runs` gains
   `idempotency_key text unique` (migration 0005 addition below) so the
   memoization lookup is exact.

   ```sql
   alter table agent_runs
     add column if not exists idempotency_key text;
   create unique index if not exists agent_runs_idem_uidx
     on agent_runs(idempotency_key) where idempotency_key is not null;
   ```

   `idempotency_key = ${runId}:${stepKey}:${planStepId}`.

3. **Engine injection.** `WorkerDeps.engine` stays `WorkflowEngine`; the
   composition root (`apps/api` or a new worker entrypoint) injects
   `createPostgresWorkflowEngine` when `DATABASE_URL` is set, else the
   in-memory engine. `executePlan` calls `engine.start(manifest, {plan})`
   then `engine.drive`/polls `get(runId)` as today — `drive` returns at
   terminal state or budget exhaustion, so the existing 50ms poll loop is
   replaced by `await engine.drive(runId)` plus a status check.

4. **Run ↔ task binding.** `task_runs.task_id` already FKs to `tasks`;
   `start` is called with the task's run context so recovery and the
   control plane can correlate `runId ↔ taskId`.

---

## 6. Retry semantics (summary)

| Level                    | Mechanism                                                      | Default                                           |
| ------------------------ | -------------------------------------------------------------- | ------------------------------------------------- |
| Step attempt             | `StepRetryPolicy.maxAttempts` + `backoffMs` + `retryable(err)` | 1 attempt, no retry                               |
| Transient classification | handler throws `RetryableStepError` vs terminal                | all errors retryable unless policy says otherwise |
| Run lease                | `claimTtlMs` heartbeat during long steps                       | 30s TTL, 10s heartbeat                            |
| Whole-run retry          | control plane re-drives `failed` tasks per task policy         | unchanged (worker-level)                          |
| Cancellation             | `cancel_requested` + `AbortSignal`                             | cooperative, boundary-checked                     |

Backoff sleeps happen inside `drive` while the run lease is heartbeated —
a sleeping executor keeps its claim, so backoff does not cause duplicate
drivers. Alternative (preferred at scale): persist `retry_at` on the step
and release the run lease; v1 keeps the simple in-drive sleep.

---

## 7. Handler idempotency contract

Handlers are at-least-once. Acceptable patterns, in order of preference:

1. **Memoized side effects** — agent/tool calls keyed by
   `idempotency_key` (the `agent_runs` pattern in §5.2). Completion records
   make replays free.
2. **Natural idempotency** — read-only steps (analysis, review) recompute
   deterministically; cost is the only penalty.
3. **Upsert-style writes** — workspace mutations keyed by step identity.

Unacceptable: handlers that assume exactly-once side effects (e.g. "create
PR", "send notification") without an idempotency key. The registry should
encode this in handler documentation; a future `StepHandler.idempotent:
boolean` flag can enforce it at manifest-validation time.

---

## 8. Crash-injection test plan

All tests run against real Postgres (`DATABASE_URL`-gated), driving the
engine manually via `drive()`/`claimAndDrive()` — no timers, no sleeps
beyond explicit backoff=0 policies.

| #   | Scenario            | Setup                                                                                                                                                                                                  | Assert                                                                                                                                                |
| --- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | Crash between steps | 3-step manifest; executor claims run, completes step 1, then simulate crash by abandoning the executor instance (new engine object, same DB, step/run leases expired via `now` injection or short TTL) | New executor resumes at step 2; step-1 handler call count stays 1; run completes                                                                      |
| C2  | Crash mid-step      | Handler for step 2 blocks on a latch; executor thread killed (or step row manually left `running` with expired lease)                                                                                  | Recovery reclaims step with `attempt=2`; first attempt row remains `running` (crash evidence); handler invoked twice total; run completes             |
| C3  | Fencing/zombie      | Executor A claims run; force-expire its lease; executor B claims same run (fencing_token+1)                                                                                                            | A's next `assertCurrent`/step-commit CAS fails; A cannot write step output; B completes run                                                           |
| C4  | Retry then succeed  | Step handler throws `RetryableStepError` once, succeeds on attempt 2 (`maxAttempts: 3, backoffMs: 0`)                                                                                                  | `task_steps.attempt=2`, two `workflow_step_attempts` rows, run `completed`                                                                            |
| C5  | Retry exhausted     | Handler always throws, `maxAttempts: 2`                                                                                                                                                                | Step `failed`, run `failed` with `error_json`; no third attempt row                                                                                   |
| C6  | Memoized replay     | Step 1 completes; crash; resume                                                                                                                                                                        | Step-1 `output_json` replayed as step-2 input; handler 1 not re-invoked (spy count)                                                                   |
| C7  | Cancellation        | `requestCancel` while step 2 in-flight (handler waits on signal)                                                                                                                                       | Step 2 attempt `failed`/`cancelled`, remaining steps `skipped`, run `cancelled`, signal aborted                                                       |
| C8  | Version pinning     | Run started under manifest v1; registry restarted containing only v2 handler                                                                                                                           | `drive` fails run with `handler_version_missing`; no step executes                                                                                    |
| C9  | Concurrent drivers  | Two engine instances call `claimAndDrive()` simultaneously on N runs                                                                                                                                   | Each run claimed exactly once (`for update skip locked`); no double step commits                                                                      |
| C10 | Worker integration  | `executePlan` path with pg engine + fake model                                                                                                                                                         | Plan levels persist as `task_steps`; killing worker mid-plan and restarting resumes without re-calling completed agent steps (agent_runs memoization) |

Crash simulation technique: prefer **lease expiry via injected `now`** or
short TTLs + real `setTimeout` over process kills — deterministic and
CI-friendly. One true process-kill test (spawn executor, `SIGKILL`, respawn)
is included as C2b for confidence.

---

## 9. Operations notes

- **Metrics:** gauge `task_runs` by status; count `workflow_step_attempts`
  by status/attempt; alert on runs `running` with expired leases > N min
  (stuck executor).
- **Sweeper (optional v2):** mark `workflow_step_attempts.status='failed'`
  where `status='running'` and `finished_at is null` and step lease expired
  — cosmetic; recovery already handles the semantics.
- **Backpressure:** `claimAndDrive` claims one run at a time per engine
  process; scale by running more engine workers, not bigger batches.
- **Temporal migration path:** the manifest/handler registry maps cleanly
  onto Temporal workflows/activities if re-execution semantics prove
  insufficient — activities become Temporal activities, manifests become
  workflow definitions. No port change required (`WorkflowEngine` is the
  seam).

---

## 10. Delivery slices

| Slice | Contents                                                                                        | Tests                                         |
| ----- | ----------------------------------------------------------------------------------------------- | --------------------------------------------- |
| D1 ✅ | Migration 0005 + `platform/workflow` manifest/handler/registry types                            | type tests, registry unit tests               |
| D2 ✅ | `services/workflow-engine` (`@ai-toolkit/durable-workflow-engine`): store, claim, drive, cancel | C1–C9 (7 pg-gated crash-injection tests pass) |
| D3 ✅ | Worker integration: manifest builder, `plan_level_executor`, agent_runs idempotency             | worker suite + durable e2e (pg-gated)         |
| D4 ✅ | Composition: `createDurableWorkerStack` injects engine+handler+memo into the worker             | composition unit test + durable e2e           |

D1+D2 are the P0/P1 deliverable; D3–D4 complete the vertical slice.
