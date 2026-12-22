import { describe, expect, it } from 'vitest';
import type { RepoIndex } from '@ai-toolkit/platform-repo-index';
import { deriveRecommendations } from './detectors';
import { createRecommendationStore } from './recommendations';
import { createMemoryStore, memoryIsStale } from './memory';

const REV = 'a'.repeat(40);

function index(overrides: Partial<RepoIndex> = {}): RepoIndex {
  return {
    schemaVersion: '1.0',
    repositoryId: 'repo_1',
    commitSha: REV,
    rootHash: 'root',
    indexedAt: new Date().toISOString(),
    files: [],
    symbols: [],
    imports: [],
    packages: [],
    tests: [],
    stats: {
      fileCount: 0,
      symbolCount: 0,
      importCount: 0,
      packageCount: 0,
      testCount: 0,
      excludedCount: 0,
      byLanguage: {},
    },
    ...overrides,
  };
}

const file = (path: string, sizeBytes = 100) => ({
  path,
  language: 'typescript' as const,
  sizeBytes,
  sha256: `hash-${path}`,
  generated: false,
  vendor: false,
});

const sym = (path: string, exported = true) => ({
  id: `sym-${path}`,
  name: 'f',
  kind: 'function' as const,
  path,
  startLine: 1,
  endLine: 5,
  exported,
  provenance: {
    extractor: 'test',
    parser: 'regex' as const,
    completeness: 'syntax' as const,
    sourcePath: path,
    revision: REV,
  },
});

describe('deriveRecommendations', () => {
  it('flags source files with exported symbols but no mapped test', () => {
    const recs = deriveRecommendations(
      index({
        files: [file('src/a.ts'), file('src/a.test.ts'), file('src/b.ts')],
        symbols: [sym('src/a.ts'), sym('src/b.ts')],
        tests: [
          {
            path: 'src/a.test.ts',
            language: 'typescript',
            subjectPath: 'src/a.ts',
          },
        ],
      }),
    );
    const missing = recs.filter(r => r.kind === 'missing-test-coverage');
    expect(missing).toHaveLength(1);
    expect(missing[0]!.evidence[0]!.path).toBe('src/b.ts');
    expect(missing[0]!.sourceRevision).toBe(REV);
    expect(missing[0]!.status).toBe('open');
  });

  it('flags oversized files and unresolved relative imports', () => {
    const recs = deriveRecommendations(
      index({
        files: [file('src/big.ts', 200_000), file('src/user.ts')],
        imports: [
          {
            fromPath: 'src/user.ts',
            specifier: './gone',
            kind: 'import',
            line: 3,
            provenance: {
              extractor: 'test',
              parser: 'regex',
              completeness: 'syntax',
              sourcePath: 'src/user.ts',
              revision: REV,
            },
          },
          {
            fromPath: 'src/user.ts',
            specifier: 'react',
            kind: 'import',
            line: 1,
            provenance: {
              extractor: 'test',
              parser: 'regex',
              completeness: 'syntax',
              sourcePath: 'src/user.ts',
              revision: REV,
            },
          },
        ],
      }),
      { oversizedBytes: 100_000 },
    );
    expect(recs.some(r => r.kind === 'oversized-file')).toBe(true);
    const unresolved = recs.filter(
      r => r.kind === 'unresolved-internal-import',
    );
    expect(unresolved).toHaveLength(1); // 'react' is external — not flagged
    expect(unresolved[0]!.evidence[0]!.name).toBe('./gone');
  });

  it('flags declared-but-unused dependencies at low confidence', () => {
    const recs = deriveRecommendations(
      index({
        packages: [
          {
            name: 'app',
            path: 'package.json',
            dependencies: ['left-pad', 'react'],
            devDependencies: ['vitest'],
            provenance: {
              extractor: 'test',
              parser: 'regex',
              completeness: 'syntax',
              sourcePath: 'package.json',
              revision: REV,
            },
          },
        ],
        imports: [
          {
            fromPath: 'src/x.ts',
            specifier: 'react',
            kind: 'import',
            line: 1,
            provenance: {
              extractor: 'test',
              parser: 'regex',
              completeness: 'syntax',
              sourcePath: 'src/x.ts',
              revision: REV,
            },
          },
        ],
      }),
    );
    const unused = recs.filter(r => r.kind === 'unused-dependency');
    expect(unused.map(r => r.evidence[0]!.name).sort()).toEqual([
      'left-pad',
      'vitest',
    ]);
    expect(unused.every(r => r.confidence === 'low')).toBe(true);
  });
});

describe('recommendation store', () => {
  it('upserts by dedupeKey and preserves dispositions across re-derivation', async () => {
    const store = createRecommendationStore();
    const [first] = deriveRecommendations(
      index({ files: [file('src/b.ts')], symbols: [sym('src/b.ts')] }),
    );
    const a = await store.upsert(first!);
    await store.decide(a.recommendationId, {
      status: 'dismissed',
      decidedBy: 'alice',
      reason: 'false positive',
    });

    // Re-derive on a newer revision — same dedupeKey, new evidence.
    const [second] = deriveRecommendations(
      index({
        commitSha: 'b'.repeat(40),
        files: [file('src/b.ts')],
        symbols: [sym('src/b.ts')],
      }),
    );
    const b = await store.upsert(second!);
    expect(b.recommendationId).toBe(a.recommendationId);
    expect(b.status).toBe('dismissed');
    expect(b.decidedBy).toBe('alice');
    expect(b.sourceRevision).toBe('b'.repeat(40)); // evidence refreshed
    expect(await store.list({ status: 'open' })).toHaveLength(0);
  });
});

describe('memory store', () => {
  it('stales memories on revision change per revalidation policy', async () => {
    const store = createMemoryStore();
    const mem = await store.add({
      projectId: 'proj_1',
      kind: 'fact',
      content: 'auth uses JWT',
      provenance: { sourceRevision: 'rev_a', sourcePath: 'src/auth.ts' },
      revalidation: { policy: { type: 'until-revision-change' } },
    });
    expect(memoryIsStale(mem, 'rev_a')).toBe(false);
    expect(memoryIsStale(mem, 'rev_b')).toBe(true);

    const revalidated = await store.revalidate(mem.memoryId, 'rev_b');
    expect(memoryIsStale(revalidated!, 'rev_b')).toBe(false);
    expect(revalidated!.revalidation.lastValidatedRevision).toBe('rev_b');
  });

  it('honours ttl expiry and manual retraction', async () => {
    const store = createMemoryStore(() => new Date('2025-01-01T00:00:00Z'));
    const ttl = await store.add({
      projectId: 'proj_1',
      kind: 'finding',
      content: 'temp note',
      provenance: { sourceRevision: 'rev_a' },
      revalidation: {
        policy: { type: 'ttl', expiresAt: '2025-01-02T00:00:00Z' },
      },
    });
    expect(memoryIsStale(ttl, 'rev_a', new Date('2025-01-03T00:00:00Z'))).toBe(
      true,
    );

    const manual = await store.add({
      projectId: 'proj_1',
      kind: 'convention',
      content: 'always rebase',
      provenance: { sourceRevision: 'rev_a' },
      revalidation: { policy: { type: 'manual' } },
    });
    expect(memoryIsStale(manual, 'rev_z')).toBe(false);

    const gone = await store.retract(manual.memoryId, 'superseded');
    expect(gone!.status).toBe('retracted');
    expect(gone!.retractionReason).toBe('superseded');
    expect(memoryIsStale(gone!, 'rev_a')).toBe(true);
  });
});
