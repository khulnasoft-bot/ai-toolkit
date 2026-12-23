-- Phase 7: continuous engineering intelligence — project memories and
-- evidence-linked recommendations. Both are tenant-scoped (project_id) and
-- carry provenance/revision binding per architecture/PLAN/08 §3.

CREATE TABLE IF NOT EXISTS project_memories (
  memory_id          text PRIMARY KEY,
  project_id         text NOT NULL,
  kind               text NOT NULL,
  content            text NOT NULL,
  provenance_json    jsonb NOT NULL,
  revalidation_json  jsonb NOT NULL,
  status             text NOT NULL DEFAULT 'active',
  retraction_reason  text,
  created_at         timestamptz NOT NULL,
  updated_at         timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS project_memories_project_idx
  ON project_memories (project_id, status);

CREATE TABLE IF NOT EXISTS project_recommendations (
  recommendation_id  text PRIMARY KEY,
  dedupe_key         text NOT NULL,
  repository_id      text NOT NULL,
  project_id         text,
  kind               text NOT NULL,
  title              text NOT NULL,
  rationale          text NOT NULL,
  evidence_json      jsonb NOT NULL,
  confidence         text NOT NULL,
  source_revision    text NOT NULL,
  status             text NOT NULL DEFAULT 'open',
  decided_by         text,
  decided_at         timestamptz,
  decision_reason    text,
  created_at         timestamptz NOT NULL,
  updated_at         timestamptz NOT NULL,
  UNIQUE (repository_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS project_recommendations_repo_idx
  ON project_recommendations (repository_id, status);
CREATE INDEX IF NOT EXISTS project_recommendations_project_idx
  ON project_recommendations (project_id, status);
