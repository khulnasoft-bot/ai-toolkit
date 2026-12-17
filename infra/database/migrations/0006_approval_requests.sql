-- Approval requests: durable human-intervention queue (P4). Each row binds a
-- pending/decided request to the exact verified-manifest publication target
-- observed at request time; decisions re-validate against the current
-- manifest before granting a PublicationApproval.

create table if not exists approval_requests (
  id text primary key,
  task_id text not null references tasks(id),
  action text not null default 'publication',
  status text not null default 'pending',
  repository_id text,
  base_sha text,
  candidate_tree_sha text,
  target_branch text,
  manifest_id text,
  requested_by text,
  requested_at timestamptz not null default now(),
  expires_at timestamptz,
  decided_by text,
  decided_at timestamptz,
  decision_reason text,
  approval_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists approval_requests_task_idx on approval_requests(task_id);
create index if not exists approval_requests_status_idx
  on approval_requests(status) where status = 'pending';
