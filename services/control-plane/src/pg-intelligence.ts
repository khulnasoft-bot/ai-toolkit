import { Pool, type PoolConfig } from 'pg';
import { createId, ID_PREFIXES } from '@ai-toolkit/platform-contracts';
import {
  type MemoryEntry,
  type MemoryKind,
  type MemoryStatus,
  type MemoryStore,
} from '@ai-toolkit/platform-intelligence';
import type {
  EngineeringRecommendation,
  RecommendationKind,
  RecommendationStatus,
  RecommendationStore,
} from '@ai-toolkit/platform-intelligence';

export interface PostgresIntelligenceOptions {
  connectionString?: string;
  poolConfig?: PoolConfig;
  pool?: Pool;
}

export interface PostgresIntelligenceStores {
  recommendations: RecommendationStore;
  memories: MemoryStore;
  close(): Promise<void>;
}

interface MemoryRow {
  memory_id: string;
  project_id: string;
  kind: string;
  content: string;
  provenance_json: MemoryEntry['provenance'];
  revalidation_json: MemoryEntry['revalidation'];
  status: string;
  retraction_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

interface RecommendationRow {
  recommendation_id: string;
  dedupe_key: string;
  repository_id: string;
  project_id: string | null;
  kind: string;
  title: string;
  rationale: string;
  evidence_json: EngineeringRecommendation['evidence'];
  confidence: string;
  source_revision: string;
  status: string;
  decided_by: string | null;
  decided_at: Date | null;
  decision_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

const MEMORY_COLUMNS = `memory_id, project_id, kind, content, provenance_json,
  revalidation_json, status, retraction_reason, created_at, updated_at`;

const REC_COLUMNS = `recommendation_id, dedupe_key, repository_id, project_id,
  kind, title, rationale, evidence_json, confidence, source_revision, status,
  decided_by, decided_at, decision_reason, created_at, updated_at`;

function json<T>(value: T | string | null | undefined): T | undefined {
  if (value === null || value === undefined) return undefined;
  return (typeof value === 'string' ? JSON.parse(value) : value) as T;
}

function memoryFromRow(row: MemoryRow): MemoryEntry {
  return {
    memoryId: row.memory_id,
    projectId: row.project_id,
    kind: row.kind as MemoryKind,
    content: row.content,
    provenance: json(row.provenance_json) ?? { sourceRevision: '' },
    revalidation: json(row.revalidation_json) ?? {
      policy: { type: 'manual' },
    },
    status: row.status as MemoryStatus,
    retractionReason: row.retraction_reason ?? undefined,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function recommendationFromRow(
  row: RecommendationRow,
): EngineeringRecommendation {
  return {
    recommendationId: row.recommendation_id,
    repositoryId: row.repository_id,
    projectId: row.project_id ?? undefined,
    dedupeKey: row.dedupe_key,
    kind: row.kind as RecommendationKind,
    title: row.title,
    rationale: row.rationale,
    evidence: json(row.evidence_json) ?? [],
    confidence: row.confidence as EngineeringRecommendation['confidence'],
    sourceRevision: row.source_revision,
    status: row.status as RecommendationStatus,
    decidedBy: row.decided_by ?? undefined,
    decidedAt: row.decided_at?.toISOString(),
    decisionReason: row.decision_reason ?? undefined,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/**
 * Postgres-backed intelligence stores (migration 0007). Recommendation
 * upserts are keyed on (repository_id, dedupe_key) and preserve existing
 * human dispositions, matching the in-memory store semantics.
 */
export function createPostgresIntelligenceStores(
  options: PostgresIntelligenceOptions,
): PostgresIntelligenceStores {
  const ownsPool = !options.pool;
  const pool =
    options.pool ??
    new Pool({
      connectionString: options.connectionString,
      ...options.poolConfig,
    });

  const recommendations: RecommendationStore = {
    async upsert(input) {
      // Preserve dispositions: ON CONFLICT updates evidence/revision fields
      // but keeps status/decision columns from the existing row.
      const { rows } = await pool.query<RecommendationRow>(
        `insert into project_recommendations
           (recommendation_id, dedupe_key, repository_id, project_id, kind,
            title, rationale, evidence_json, confidence, source_revision,
            status, created_at, updated_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'open', now(), now())
         on conflict (repository_id, dedupe_key) do update set
           project_id = excluded.project_id,
           kind = excluded.kind,
           title = excluded.title,
           rationale = excluded.rationale,
           evidence_json = excluded.evidence_json,
           confidence = excluded.confidence,
           source_revision = excluded.source_revision,
           updated_at = now()
         returning ${REC_COLUMNS}`,
        [
          input.recommendationId,
          input.dedupeKey,
          input.repositoryId,
          input.projectId ?? null,
          input.kind,
          input.title,
          input.rationale,
          JSON.stringify(input.evidence),
          input.confidence,
          input.sourceRevision,
        ],
      );
      return recommendationFromRow(rows[0]!);
    },

    async get(recommendationId) {
      const { rows } = await pool.query<RecommendationRow>(
        `select ${REC_COLUMNS} from project_recommendations
         where recommendation_id = $1`,
        [recommendationId],
      );
      return rows[0] ? recommendationFromRow(rows[0]) : undefined;
    },

    async list(filter = {}) {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter.repositoryId) {
        params.push(filter.repositoryId);
        clauses.push(`repository_id = $${params.length}`);
      }
      if (filter.projectId) {
        params.push(filter.projectId);
        clauses.push(`project_id = $${params.length}`);
      }
      if (filter.status) {
        params.push(filter.status);
        clauses.push(`status = $${params.length}`);
      }
      if (filter.kind) {
        params.push(filter.kind);
        clauses.push(`kind = $${params.length}`);
      }
      const where = clauses.length ? `where ${clauses.join(' and ')}` : '';
      const { rows } = await pool.query<RecommendationRow>(
        `select ${REC_COLUMNS} from project_recommendations ${where}
         order by updated_at desc`,
        params,
      );
      return rows.map(recommendationFromRow);
    },

    async decide(recommendationId, decision) {
      const { rows } = await pool.query<RecommendationRow>(
        `update project_recommendations set
           status = $2, decided_by = $3, decided_at = now(),
           decision_reason = $4, updated_at = now()
         where recommendation_id = $1
         returning ${REC_COLUMNS}`,
        [
          recommendationId,
          decision.status,
          decision.decidedBy,
          decision.reason ?? null,
        ],
      );
      return rows[0] ? recommendationFromRow(rows[0]) : undefined;
    },
  };

  const memories: MemoryStore = {
    async add(input) {
      const memoryId = createId(ID_PREFIXES.memory);
      const { rows } = await pool.query<MemoryRow>(
        `insert into project_memories
           (memory_id, project_id, kind, content, provenance_json,
            revalidation_json, status, created_at, updated_at)
         values ($1,$2,$3,$4,$5,$6,'active', now(), now())
         returning ${MEMORY_COLUMNS}`,
        [
          memoryId,
          input.projectId,
          input.kind,
          input.content,
          JSON.stringify(input.provenance),
          JSON.stringify(input.revalidation),
        ],
      );
      return memoryFromRow(rows[0]!);
    },

    async get(memoryId) {
      const { rows } = await pool.query<MemoryRow>(
        `select ${MEMORY_COLUMNS} from project_memories where memory_id = $1`,
        [memoryId],
      );
      return rows[0] ? memoryFromRow(rows[0]) : undefined;
    },

    async list(projectId, filter = {}) {
      const clauses = ['project_id = $1'];
      const params: unknown[] = [projectId];
      if (filter.status) {
        params.push(filter.status);
        clauses.push(`status = $${params.length}`);
      }
      const { rows } = await pool.query<MemoryRow>(
        `select ${MEMORY_COLUMNS} from project_memories
         where ${clauses.join(' and ')} order by created_at desc`,
        params,
      );
      return rows.map(memoryFromRow);
    },

    async revalidate(memoryId, revision) {
      // Merge lastValidated fields into the stored revalidation policy.
      const { rows } = await pool.query<MemoryRow>(
        `update project_memories set
           revalidation_json = revalidation_json || $2::jsonb,
           status = 'active', updated_at = now()
         where memory_id = $1
         returning ${MEMORY_COLUMNS}`,
        [
          memoryId,
          JSON.stringify({
            lastValidatedAt: new Date().toISOString(),
            lastValidatedRevision: revision,
          }),
        ],
      );
      return rows[0] ? memoryFromRow(rows[0]) : undefined;
    },

    async retract(memoryId, reason) {
      const { rows } = await pool.query<MemoryRow>(
        `update project_memories set
           status = 'retracted', retraction_reason = $2, updated_at = now()
         where memory_id = $1
         returning ${MEMORY_COLUMNS}`,
        [memoryId, reason ?? null],
      );
      return rows[0] ? memoryFromRow(rows[0]) : undefined;
    },
  };

  return {
    recommendations,
    memories,
    async close() {
      if (ownsPool) await pool.end();
    },
  };
}
