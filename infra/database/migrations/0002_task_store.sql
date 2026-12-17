-- TaskStore persistence reconciliation (services/control-plane TaskStore port).
-- Maps StoredTask/PlanGraph/TaskArtifact/StoredApproval/EventEnvelope onto the
-- blueprint tables from 0001_init.sql.

-- artifacts: candidates carry inline content, not just object-storage URIs.
alter table artifacts alter column uri drop not null;
alter table artifacts add column if not exists content text;
-- Insertion order for "latest artifact" lookups (created_at can tie).
alter table artifacts add column if not exists seq bigserial;

-- approvals: full candidate/target binding fields used by PublicationApproval.
alter table approvals add column if not exists repository_id text;
alter table approvals add column if not exists base_sha text;
alter table approvals add column if not exists target_branch text;
alter table approvals add column if not exists seq bigserial;

-- Ordered domain-event log backing StoredTask.events. The envelope is stored
-- verbatim in envelope_json; columns exist for indexing/filtering.
create table if not exists task_events (
  seq bigserial primary key,
  event_id text not null unique,
  task_id text not null references tasks(id),
  event_type text not null,
  occurred_at timestamptz not null,
  envelope_json jsonb not null
);
create index if not exists task_events_task_idx on task_events(task_id, seq);
