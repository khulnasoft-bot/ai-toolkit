import { Pool, type PoolClient, type PoolConfig } from 'pg';
import {
  ARTIFACT_SCHEMA_VERSION,
  type ApprovalRequest,
  type ApprovalRequestStatus,
  type EventEnvelope,
  type TaskArtifact,
  type TaskSpec,
} from '@ai-toolkit/platform-contracts';
import type { PlanGraph } from '@ai-toolkit/platform-agent-planner';
import type { StoredApproval, StoredTask, TaskStore } from './task-store';

export interface PostgresTaskStoreOptions {
  /** Postgres connection string, e.g. postgres://aitk:aitk@localhost:5432/aitk */
  connectionString?: string;
  /** Extra PoolConfig fields merged over connectionString. */
  poolConfig?: PoolConfig;
  /** Inject an existing pool (caller retains ownership of close()). */
  pool?: Pool;
}

export interface PostgresTaskStore extends TaskStore {
  close(): Promise<void>;
}

interface TaskRow {
  spec: TaskSpec;
}

interface ArtifactRow {
  id: string;
  task_id: string;
  kind: string;
  uri: string | null;
  content: string | null;
  sha256: string | null;
  metadata_json: Record<string, unknown> | null;
  created_at: Date;
}

interface ApprovalRow {
  id: string;
  task_id: string;
  candidate_tree_sha: string | null;
  approver_id: string | null;
  scope: string | null;
  expires_at: Date | null;
  nonce: string | null;
  repository_id: string | null;
  base_sha: string | null;
  target_branch: string | null;
  created_at: Date;
}

interface ApprovalRequestRow {
  id: string;
  task_id: string;
  action: string;
  status: string;
  repository_id: string | null;
  base_sha: string | null;
  candidate_tree_sha: string | null;
  target_branch: string | null;
  manifest_id: string | null;
  requested_by: string | null;
  requested_at: Date;
  expires_at: Date | null;
  decided_by: string | null;
  decided_at: Date | null;
  decision_reason: string | null;
  approval_id: string | null;
}

const APPROVAL_REQUEST_COLUMNS = `id, task_id, action, status, repository_id,
  base_sha, candidate_tree_sha, target_branch, manifest_id, requested_by,
  requested_at, expires_at, decided_by, decided_at, decision_reason, approval_id`;

type Queryable = Pool | PoolClient;

/**
 * Inserts domain events into both `task_events` (read model) and
 * `outbox_events` (transport) using the given queryable — callers wrap
 * multi-statement sequences in a transaction so state + events commit
 * atomically.
 */
async function insertEventRows(
  q: Queryable,
  taskId: string,
  events: EventEnvelope[],
): Promise<void> {
  for (const event of events) {
    await q.query(
      `insert into task_events (event_id, task_id, event_type, occurred_at, envelope_json)
       values ($1, $2, $3, $4, $5)
       on conflict (event_id) do nothing`,
      [
        event.eventId,
        taskId,
        event.eventType,
        event.occurredAt,
        JSON.stringify(event),
      ],
    );
    await q.query(
      `insert into outbox_events (id, aggregate_type, aggregate_id, event_type, payload_json)
       values ($1, 'task', $2, $3, $4)
       on conflict (id) do nothing`,
      [event.eventId, taskId, event.eventType, JSON.stringify(event)],
    );
  }
}

function artifactFromRow(row: ArtifactRow): TaskArtifact {
  return {
    schemaVersion: ARTIFACT_SCHEMA_VERSION,
    artifactId: row.id,
    taskId: row.task_id,
    kind: row.kind,
    content: row.content ?? undefined,
    uri: row.uri ?? undefined,
    sha256: row.sha256 ?? undefined,
    createdAt: row.created_at.toISOString(),
    metadata: row.metadata_json ?? undefined,
  };
}

function approvalFromRow(row: ApprovalRow): StoredApproval {
  return {
    approvalId: row.id,
    taskId: row.task_id,
    grantedBy: row.approver_id ?? '',
    grantedAt: row.created_at.toISOString(),
    expiresAt: row.expires_at?.toISOString(),
    candidateTreeSha: row.candidate_tree_sha ?? '',
    repositoryId: row.repository_id ?? undefined,
    baseSha: row.base_sha ?? undefined,
    targetBranch: row.target_branch ?? undefined,
    nonce: row.nonce ?? undefined,
    scope: row.scope ? (JSON.parse(row.scope) as string[]) : undefined,
  };
}

function approvalRequestFromRow(row: ApprovalRequestRow): ApprovalRequest {
  return {
    requestId: row.id,
    taskId: row.task_id,
    action: row.action as ApprovalRequest['action'],
    status: row.status as ApprovalRequestStatus,
    repositoryId: row.repository_id ?? undefined,
    baseSha: row.base_sha ?? undefined,
    candidateTreeSha: row.candidate_tree_sha ?? undefined,
    targetBranch: row.target_branch ?? undefined,
    manifestId: row.manifest_id ?? undefined,
    requestedBy: row.requested_by ?? undefined,
    requestedAt: row.requested_at.toISOString(),
    expiresAt: row.expires_at?.toISOString(),
    decidedBy: row.decided_by ?? undefined,
    decidedAt: row.decided_at?.toISOString(),
    decisionReason: row.decision_reason ?? undefined,
    approvalId: row.approval_id ?? undefined,
  };
}

/**
 * Postgres-backed TaskStore (blueprint `08`: PostgreSQL owns durable business
 * records). Maps the store port onto the `infra/database` schema: tasks.spec
 * jsonb, task_plans.graph_json, artifacts, approvals, task_events.
 *
 * Requires migrations 0001 + 0002 applied. `saveWithEvents`/`insertWithEvents`
 * persist task state and domain events in a single transaction, closing the
 * atomicity gap the in-memory store still has.
 */
export function createPostgresTaskStore(
  options: PostgresTaskStoreOptions,
): PostgresTaskStore {
  const ownsPool = !options.pool;
  const pool =
    options.pool ??
    new Pool({
      connectionString: options.connectionString,
      ...options.poolConfig,
    });

  async function loadEvents(taskId: string): Promise<EventEnvelope[]> {
    const res = await pool.query<{ envelope_json: EventEnvelope }>(
      'select envelope_json from task_events where task_id = $1 order by seq asc',
      [taskId],
    );
    return res.rows.map(r => r.envelope_json);
  }

  async function getPlan(taskId: string): Promise<PlanGraph | undefined> {
    const res = await pool.query<{ graph_json: PlanGraph }>(
      'select graph_json from task_plans where task_id = $1 order by version desc limit 1',
      [taskId],
    );
    return res.rows[0]?.graph_json;
  }

  return {
    async get(taskId) {
      const res = await pool.query<TaskRow>(
        'select spec from tasks where id = $1',
        [taskId],
      );
      const row = res.rows[0];
      if (!row) return undefined;
      return { task: row.spec, events: await loadEvents(taskId) };
    },

    getPlan,

    async listByStatus(status) {
      const res = await pool.query<TaskRow>(
        'select spec from tasks where status = $1 order by created_at asc',
        [status],
      );
      return Promise.all(
        res.rows.map(async row => ({
          task: row.spec,
          events: await loadEvents(row.spec.taskId),
        })),
      );
    },

    async listByProject(projectId) {
      const res = await pool.query<TaskRow>(
        'select spec from tasks where project_id = $1 order by created_at asc',
        [projectId],
      );
      return Promise.all(
        res.rows.map(async row => ({
          task: row.spec,
          events: await loadEvents(row.spec.taskId),
        })),
      );
    },

    async insert(record) {
      const task = record.task;
      await pool.query(
        `insert into tasks (id, project_id, repository_id, base_sha, status, spec, version, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          task.taskId,
          task.projectId,
          task.repository.repositoryId,
          task.repository.baseSha,
          task.status,
          JSON.stringify(task),
          task.version,
          task.createdAt,
          task.updatedAt,
        ],
      );
    },

    async insertWithEvents(record, events) {
      const task = record.task;
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query(
          `insert into tasks (id, project_id, repository_id, base_sha, status, spec, version, created_at, updated_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            task.taskId,
            task.projectId,
            task.repository.repositoryId,
            task.repository.baseSha,
            task.status,
            JSON.stringify(task),
            task.version,
            task.createdAt,
            task.updatedAt,
          ],
        );
        await insertEventRows(client, task.taskId, events);
        await client.query('commit');
      } catch (err) {
        await client.query('rollback').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },

    async savePlan(plan) {
      const existing = await getPlan(plan.taskId);
      if (existing) return existing;
      await pool.query(
        `insert into task_plans (id, task_id, version, graph_json)
         values ($1, $2, $3, $4)
         on conflict (task_id, version) do nothing`,
        [plan.planId, plan.taskId, 1, JSON.stringify(plan)],
      );
      return (await getPlan(plan.taskId)) ?? plan;
    },

    async appendEvents(taskId, events: EventEnvelope[]) {
      if (events.length === 0) return;
      const client = await pool.connect();
      try {
        await client.query('begin');
        await insertEventRows(client, taskId, events);
        await client.query('commit');
      } catch (err) {
        await client.query('rollback').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },

    async saveArtifact(artifact) {
      await pool.query(
        `insert into artifacts (id, task_id, kind, uri, content, sha256, metadata_json, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          artifact.artifactId,
          artifact.taskId,
          artifact.kind,
          artifact.uri ?? null,
          artifact.content ?? null,
          artifact.sha256 ?? null,
          artifact.metadata ? JSON.stringify(artifact.metadata) : null,
          artifact.createdAt,
        ],
      );
    },

    async listArtifacts(taskId) {
      const res = await pool.query<ArtifactRow>(
        'select id, task_id, kind, uri, content, sha256, metadata_json, created_at from artifacts where task_id = $1 order by seq asc',
        [taskId],
      );
      return res.rows.map(artifactFromRow);
    },

    async getArtifact(taskId, artifactId) {
      const res = await pool.query<ArtifactRow>(
        `select id, task_id, kind, uri, content, sha256, metadata_json, created_at
         from artifacts where task_id = $1 and id = $2`,
        [taskId, artifactId],
      );
      const row = res.rows[0];
      return row ? artifactFromRow(row) : undefined;
    },

    async saveApproval(approval) {
      await pool.query(
        `insert into approvals
           (id, task_id, candidate_tree_sha, action, approver_id, scope, expires_at, nonce,
            repository_id, base_sha, target_branch, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          approval.approvalId,
          approval.taskId,
          approval.candidateTreeSha,
          'publication',
          approval.grantedBy,
          approval.scope ? JSON.stringify(approval.scope) : null,
          approval.expiresAt ?? null,
          approval.nonce ?? null,
          approval.repositoryId ?? null,
          approval.baseSha ?? null,
          approval.targetBranch ?? null,
          approval.grantedAt,
        ],
      );
    },

    async listApprovals(taskId) {
      const res = await pool.query<ApprovalRow>(
        `select id, task_id, candidate_tree_sha, approver_id, scope, expires_at, nonce,
                repository_id, base_sha, target_branch, created_at
         from approvals where task_id = $1 order by seq asc`,
        [taskId],
      );
      return res.rows.map(approvalFromRow);
    },

    async saveApprovalRequest(request) {
      await pool.query(
        `insert into approval_requests
           (id, task_id, action, status, repository_id, base_sha,
            candidate_tree_sha, target_branch, manifest_id, requested_by,
            requested_at, expires_at, decided_by, decided_at, decision_reason,
            approval_id, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
                 $15, $16, $17, $18)
         on conflict (id) do update set
           status = excluded.status,
           decided_by = excluded.decided_by,
           decided_at = excluded.decided_at,
           decision_reason = excluded.decision_reason,
           approval_id = excluded.approval_id,
           updated_at = excluded.updated_at`,
        [
          request.requestId,
          request.taskId,
          request.action,
          request.status,
          request.repositoryId ?? null,
          request.baseSha ?? null,
          request.candidateTreeSha ?? null,
          request.targetBranch ?? null,
          request.manifestId ?? null,
          request.requestedBy ?? null,
          request.requestedAt,
          request.expiresAt ?? null,
          request.decidedBy ?? null,
          request.decidedAt ?? null,
          request.decisionReason ?? null,
          request.approvalId ?? null,
          request.requestedAt,
          new Date().toISOString(),
        ],
      );
    },

    async getApprovalRequest(requestId) {
      const res = await pool.query<ApprovalRequestRow>(
        `select ${APPROVAL_REQUEST_COLUMNS} from approval_requests where id = $1`,
        [requestId],
      );
      const row = res.rows[0];
      return row ? approvalRequestFromRow(row) : undefined;
    },

    async listApprovalRequests(filter = {}) {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter.taskId) {
        params.push(filter.taskId);
        clauses.push(`task_id = $${params.length}`);
      }
      if (filter.status) {
        params.push(filter.status);
        clauses.push(`status = $${params.length}`);
      }
      const where = clauses.length ? `where ${clauses.join(' and ')}` : '';
      const res = await pool.query<ApprovalRequestRow>(
        `select ${APPROVAL_REQUEST_COLUMNS} from approval_requests ${where} order by requested_at asc`,
        params,
      );
      return res.rows.map(approvalRequestFromRow);
    },

    async save(next, expectedVersion) {
      const res = await pool.query(
        `update tasks
         set spec = $1, status = $2, version = $3, updated_at = $4
         where id = $5 and version = $6`,
        [
          JSON.stringify(next),
          next.status,
          next.version,
          next.updatedAt,
          next.taskId,
          expectedVersion,
        ],
      );
      return res.rowCount === 1;
    },

    async saveWithEvents(next, expectedVersion, events) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const res = await client.query(
          `update tasks
           set spec = $1, status = $2, version = $3, updated_at = $4
           where id = $5 and version = $6`,
          [
            JSON.stringify(next),
            next.status,
            next.version,
            next.updatedAt,
            next.taskId,
            expectedVersion,
          ],
        );
        if (res.rowCount !== 1) {
          await client.query('rollback');
          return false;
        }
        await insertEventRows(client, next.taskId, events);
        await client.query('commit');
        return true;
      } catch (err) {
        await client.query('rollback').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },

    async close() {
      if (ownsPool) await pool.end();
    },
  };
}
