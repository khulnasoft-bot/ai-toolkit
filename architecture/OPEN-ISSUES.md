# Open issues — AI Toolkit platform

Known gaps tracked from `REFACTORING_PLAN.md` work. Each entry lists the
evidence, the blocker, and acceptance criteria. When filed as GitHub issues,
label with `platform-gap` or `needs-credentials`.

## 1. Task crash-resume for intermediate states

**Status:** Resolved — `runTask` resumes from the task's current phase
(phase-ordered transitions, `verifying` skips re-execution,
`needs_changes` re-enters via `planning`), workspaces attach via
`WorkspaceSpec.reuseExisting`, agent-run memo keys are stable across runs
(`${taskId}:${planId}:level_i:stepId`), the poller claims intermediate
statuses, and a stale-lease guard stops zombie workers from failing tasks
they no longer own. Covered by `services/workflow-worker/src/resume.test.ts`.
Residual resolved: repair-cycle/no-progress counters are now persisted in
transition event payloads (`repair` snapshot on `task.started` /
`task.planned` / `task.changes_requested` events) and restored from the
task's event log on resume, so `maxRepairCycles`/`maxNoProgressRepairs`
cannot be exceeded across crashes. `needs_changes` now emits a canonical
`task.changes_requested` domain event so its payload (including the repair
snapshot) is durable. Covered by
`services/workflow-worker/src/repair-resume.test.ts`.

**Labels:** `platform-gap`

`createTaskPoller` (`apps/worker`) only claims `submitted` tasks. A worker
crash leaves tasks stranded in `validating` / `queued` / `planning` /
`running` / `verifying`. Durable _plan_ execution resumes via the Postgres
workflow engine, but the task-level state machine has no re-drive path —
`runTask` always begins at `validating`.

**Acceptance:** a reaper (or extended poller statuses) detects tasks stuck in
intermediate states past a threshold and resumes them without re-executing
completed phases; covered by a crash-injection test.

Refs: `services/workflow-worker/src/poller.ts`,
`services/workflow-worker/src/worker.ts` (`runTask`),
`architecture/specs/postgres-workflow-engine.md`.

## 2. First live-model eval baseline run

**Labels:** `needs-credentials`, `platform-gap`

`agent-evals` infrastructure landed (`runEvalBaseline`,
`compareEvalReports`, `datasets/v1/core.json` — 8 cases) but no evidence
artifact exists yet.

**Acceptance:** with provider credentials configured
(`AITK_MODEL_PROVIDER`/`AITK_MODEL_ID`/API key), compose a real `ModelPort` +
`AgentRuntime`, run `runEvalBaseline` over the v1 dataset, and persist the
resulting `EvalBaselineResult` JSON as the baseline artifact; record pass
rate, safety violations, and usage in `REFACTORING_PLAN.md`.

**Runner:** `scripts/run-eval-baseline.mjs` composes the ModelPort +
AgentRuntime from env (`AITK_MODEL_PROVIDER=openai|anthropic|fake`,
`AITK_MODEL_ID`, `AITK_<PROVIDER>_API_KEY`/`<PROVIDER>_API_KEY`) and writes
the `EvalBaselineResult` JSON (`AITK_EVAL_OUT`, dataset via
`AITK_EVAL_DATASET`). Verified end-to-end with the fake provider
(smoke run only — not a real baseline). Still blocked on credentials.

Refs: `packages/platform/agent-evals/src/baseline.ts`,
`packages/platform/agent-evals/datasets/v1/core.json`,
`scripts/run-eval-baseline.mjs`.

## 3. MinIO live verification for snapshot tarballs

**Status:** blocked (no MinIO image/registry access in this env)  
**Labels:** `platform-gap`, `needs-credentials`

`createS3ObjectStore` snapshot backing (`snapshots/<repo>/<sha>/tree.tar`)
is implemented and unit-tested, but never verified against a live MinIO
instance.

**What was verified here:** `@ai-toolkit/platform-object-store` tests pass (fs
store + S3 test is env-gated/skip when `AITK_S3_ENDPOINT` unset);
`@ai-toolkit/repository-indexer` tests pass including the object-store
snapshot publish/hit path (`acquireSnapshot` miss→publish tarball, hit→extract
without clone, and `indexRemote` persisting the tarball) using the in-memory/fs
store. This confirms the code path; it is not a live S3/MinIO roundtrip.

**Blocker:** cannot start MinIO in this environment — `minio/minio` pull is
denied (`docker pull`/compose pull access denied / quay 401). No `minio`/`mc`
binary present.

**Acceptance (still required):** `docker compose -f infra/compose/docker-compose.yml up -d
minio` (with an accessible image), set `AITK_S3_ENDPOINT`/`AITK_S3_BUCKET`/
`AITK_S3_ACCESS_KEY`/`AITK_S3_SECRET_KEY`, then run
`node scripts/verify-minio-snapshot.mjs` (builds on dist; does miss→publish,
hit→extract, and `indexRemote` roundtrip) and/or the gated S3 object-store
test. Record results in `REFACTORING_PLAN.md`.

Refs: `scripts/verify-minio-snapshot.mjs`,
`packages/platform/object-store/src/object-store.test.ts` (S3 gated),
`services/repository-indexer/src/snapshot.ts`,
`services/repository-indexer/src/index.test.ts`,
`infra/compose/docker-compose.yml`.

## 4. C10 full-process worker crash test

**Status:** resolved  
**Labels:** `platform-gap`

Engine-level crash injection is covered (scenarios C1–C9 in
`services/workflow-engine`), and there is now an end-to-end process-crash
test for the real worker entrypoint.

**Resolution:** `apps/worker/src/crash-resume.e2e.test.ts` (DATABASE_URL-gated)
submits a real task, spawns the built worker (`dist/index.mjs`) as a separate
process against Postgres with a slow verification check, waits for the task to
reach `verifying`, SIGKILLs the worker, then starts a second worker process
with fast checks. It asserts the task was stranded in a non-failed
intermediate state, then resumes to `verified` and persists a signed
verification-manifest artifact.

**Residual resolved:** mid-agent-run crash coverage added via
`WorkerDeps.crashHook` (`services/workflow-worker/src/worker.ts`) — fires at
`before_agent_run`/`after_agent_run`/`before_verify` plus forwarded
agent-runtime events (`model_call`, `tool_request`, `tool_result`,
`budget_exceeded`, `cancelled`). `apps/worker` exposes it as
`AITK_CRASH_AT=<point>` (SIGKILLs the worker process on first hit).
`apps/worker/src/crash-resume.e2e.test.ts` now includes a DATABASE_URL-gated
test that SIGKILLs the worker on the first `model_call` (mid-agent-run,
pre-tool, pre-commit) and asserts a second worker resumes the stranded
`running` task to `verified`.

Refs: `apps/worker/src/crash-resume.e2e.test.ts`,
`services/workflow-engine/src/engine.test.ts` (C1–C9),
`services/workflow-worker/src/durable-worker.test.ts`,
`architecture/specs/postgres-workflow-engine.md` (C10).

## 5. General-purpose outbox / cross-service event bus

**Status:** resolved (producer/transport foundation)  
**Labels:** `platform-gap`

The transactional outbox covers the task aggregate only: every domain event
is written to `outbox_events` in the same transaction as task state, and
`createOutboxRelay` delivers to `EventTransport`s. Events that originate
outside the task aggregate — verification completed, approval decided,
publication published — had no durable bus.

**Resolution:** added `createPostgresOutbox` (`services/control-plane/src/pg-outbox.ts`),
a generic producer-side writer that appends `EventEnvelope`s for any aggregate
into the same `outbox_events` table (idempotent on `eventId`), so the existing
`createOutboxRelay` delivers them at-least-once with the same
publish/`published_at` semantics. Added `createOutboxTransport` to compose
durable fan-out with an optional isolated local sink (SSE/in-process). Covered
by `pg-outbox.test.ts` (DATABASE_URL-gated) proving a non-task
(`verification.completed`) aggregate event is delivered once and not redelivered.
`ControlPlane.recordArtifact` now also emits durable `verification.completed` /
`candidate.verified` outbox events when a `verification-manifest` artifact is
recorded (ids-only payload; manifest content stays in the artifact).

**Residual resolved:** the control plane now fans out non-task aggregate
envelopes via `ControlPlaneOptions.outbox` (wired to `createPostgresOutbox`
in `apps/api` when `DATABASE_URL` is set): `verification.completed` →
`aggregateType: 'verification'` / manifestId, `publication.rejected` →
`'publication'` / manifestId, `draft_pr.created` → `'draft-pr'` / prId —
each causally linked (`causationId`) to its task-aggregate event and
delivered by the same outbox relay. Fan-out is best-effort; the
task-aggregate event remains authoritative. Covered by the
`non-task aggregate outbox fan-out` suite in `index.test.ts`.

**Remaining:** the verification/publication _services_ themselves still
don't originate envelopes — emission is control-plane-mediated at the
points where it records artifacts/publishes. Standalone service-level
producers (e.g. the worker emitting `verification.started` under a
verification aggregate) would need aggregate envelope definitions per
service. Task-aggregate state changes should continue to use
`TaskStore.saveWithEvents`.

Refs: `services/control-plane/src/pg-outbox.ts`,
`services/control-plane/src/outbox-relay.ts`,
`services/control-plane/src/event-transports.ts`, `apps/api/src/events.ts`.
