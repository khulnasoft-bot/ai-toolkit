-- Durable workflow engine (architecture/specs/postgres-workflow-engine.md).
-- Extends task_runs/task_steps with manifest pinning, step memoization,
-- leases/fencing, cancellation, and a per-attempt audit table. Also adds
-- agent_runs.idempotency_key so re-executed steps replay completed agent
-- assignments instead of re-calling models.

-- Run-level durable state
alter table task_runs
  add column if not exists workflow_version text,
  add column if not exists manifest_json jsonb,
  add column if not exists input_json jsonb,
  add column if not exists output_json jsonb,
  add column if not exists error_json jsonb,
  add column if not exists cursor integer not null default 0,
  add column if not exists lease_owner text,
  add column if not exists lease_expires_at timestamptz,
  add column if not exists fencing_token bigint not null default 0,
  add column if not exists cancel_requested boolean not null default false,
  add column if not exists started_at timestamptz,
  add column if not exists finished_at timestamptz,
  add column if not exists updated_at timestamptz not null default now();

create index if not exists task_runs_claim_idx
  on task_runs(status, lease_expires_at)
  where status in ('running', 'waiting', 'pending');

-- Step-level durable state
alter table task_steps
  add column if not exists step_key text,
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

-- Agent-step memoization key for re-executed workflow steps. output_json
-- stores the completed AgentOutcome so a retried level handler replays it
-- instead of re-calling the model.
alter table agent_runs
  add column if not exists idempotency_key text,
  add column if not exists output_json jsonb,
  add column if not exists finished_at timestamptz;
create unique index if not exists agent_runs_idem_uidx
  on agent_runs(idempotency_key) where idempotency_key is not null;
