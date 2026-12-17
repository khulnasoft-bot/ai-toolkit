-- One active lease row per job (task). Acquire upserts on job_id so fencing
-- tokens stay monotonic across worker restarts and takeovers.
create unique index if not exists worker_leases_job_uidx
  on worker_leases(job_id);
