import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createPostgresIntelligenceStores } from './pg-intelligence';

const databaseUrl = process.env.DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite('pg intelligence stores', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl });
  });

  afterAll(async () => {
    await pool.end();
  });

  it('upserts recommendations by dedupe key and preserves decisions', async () => {
    const stores = createPostgresIntelligenceStores({ pool });
    const base = {
      repositoryId: `repo_pg_${Date.now()}`,
      dedupeKey: 'missing-test:src/x.ts',
      kind: 'missing-test-coverage' as const,
      title: 'No test coverage mapped for src/x.ts',
      rationale: 'r',
      evidence: [{ kind: 'file' as const, path: 'src/x.ts' }],
      confidence: 'high' as const,
      sourceRevision: 'rev_a',
      status: 'open' as const,
    };

    const runId = Date.now();
    const first = await stores.recommendations.upsert({
      ...base,
      recommendationId: `rec_pg_${runId}_1`,
    });
    await stores.recommendations.decide(first.recommendationId, {
      status: 'dismissed',
      decidedBy: 'alice',
    });

    const second = await stores.recommendations.upsert({
      ...base,
      recommendationId: `rec_pg_${runId}_2`,
      sourceRevision: 'rev_b',
    });
    expect(second.recommendationId).toBe(first.recommendationId);
    expect(second.status).toBe('dismissed');
    expect(second.sourceRevision).toBe('rev_b');

    const listed = await stores.recommendations.list({
      repositoryId: base.repositoryId,
    });
    expect(listed).toHaveLength(1);
  });

  it('stores memories with provenance and revalidation merge', async () => {
    const stores = createPostgresIntelligenceStores({ pool });
    const projectId = `proj_pg_${Date.now()}`;
    const mem = await stores.memories.add({
      projectId,
      kind: 'fact',
      content: 'uses pg pool',
      provenance: { sourceRevision: 'rev_a' },
      revalidation: { policy: { type: 'until-revision-change' } },
    });
    const rev = await stores.memories.revalidate(mem.memoryId, 'rev_b');
    expect(rev!.revalidation.lastValidatedRevision).toBe('rev_b');
    expect(rev!.revalidation.policy).toEqual({
      type: 'until-revision-change',
    });

    const gone = await stores.memories.retract(mem.memoryId, 'done');
    expect(gone!.status).toBe('retracted');
    expect(gone!.retractionReason).toBe('done');

    const listed = await stores.memories.list(projectId);
    expect(listed.map(m => m.memoryId)).toContain(mem.memoryId);
  });
});
