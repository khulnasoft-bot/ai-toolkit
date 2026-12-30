import { describe, expect, it } from 'vitest';
import type {
  PackageNode,
  RepoIndex,
  SymbolEntry,
} from '@ai-toolkit/platform-repo-index';
import {
  deriveArchitectureDrift,
  deriveDriftRecommendations,
  driftToDrafts,
} from './drift';

const REV_A = 'a'.repeat(40);
const REV_B = 'b'.repeat(40);

const provenance = (revision: string, sourcePath = 'package.json') => ({
  extractor: 'test',
  parser: 'regex' as const,
  completeness: 'syntax' as const,
  sourcePath,
  revision,
});

function index(
  commitSha: string,
  overrides: Partial<RepoIndex> = {},
): RepoIndex {
  return {
    schemaVersion: '1.0',
    repositoryId: 'repo_1',
    commitSha,
    rootHash: `root-${commitSha.slice(0, 4)}`,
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

function pkg(
  name: string,
  deps: string[] = [],
  devDeps: string[] = [],
  revision = REV_B,
): PackageNode {
  const path = name === 'root' ? '' : `packages/${name}`;
  return {
    name,
    path,
    dependencies: deps,
    devDependencies: devDeps,
    provenance: provenance(
      revision,
      path ? `${path}/package.json` : 'package.json',
    ),
  };
}

function exportedSym(
  path: string,
  name: string,
  qualifiedName?: string,
): SymbolEntry {
  return {
    id: `sym-${path}-${name}`,
    name,
    kind: 'function',
    path,
    startLine: 1,
    endLine: 5,
    exported: true,
    qualifiedName,
    provenance: provenance(REV_B),
  };
}

describe('deriveArchitectureDrift', () => {
  it('reports no findings for identical structure', () => {
    const base = index(REV_A, {
      packages: [pkg('app', ['lib'], [], REV_A)],
      symbols: [exportedSym('src/a.ts', 'f')],
    });
    const cur = index(REV_B, {
      packages: [pkg('app', ['lib'], [], REV_B)],
      symbols: [exportedSym('src/a.ts', 'f')],
    });
    const report = deriveArchitectureDrift(base, cur);
    expect(report.findings).toHaveLength(0);
    expect(report.baselineRevision).toBe(REV_A);
    expect(report.currentRevision).toBe(REV_B);
  });

  it('detects package additions and removals', () => {
    const base = index(REV_A, {
      packages: [pkg('old', [], [], REV_A), pkg('stay', [], [], REV_A)],
    });
    const cur = index(REV_B, {
      packages: [pkg('stay', [], [], REV_B), pkg('new', [], [], REV_B)],
    });
    const report = deriveArchitectureDrift(base, cur);
    const kinds = report.findings.map(f => `${f.kind}:${f.subject}`);
    expect(kinds).toContain('package-added:new');
    expect(kinds).toContain('package-removed:old');
    expect(report.summary['package-added']).toBe(1);
    expect(report.summary['package-removed']).toBe(1);
  });

  it('detects dependency edge additions and removals', () => {
    const base = index(REV_A, {
      packages: [
        pkg('app', ['lib', 'old-dep'], [], REV_A),
        pkg('lib', [], [], REV_A),
      ],
    });
    const cur = index(REV_B, {
      packages: [
        pkg('app', ['lib', 'new-dep'], [], REV_B),
        pkg('lib', [], [], REV_B),
      ],
    });
    const report = deriveArchitectureDrift(base, cur);
    const subjects = report.findings.map(f => f.subject);
    expect(subjects).toContain('app -> new-dep');
    expect(subjects).toContain('app -> old-dep');
    const added = report.findings.find(f => f.subject === 'app -> new-dep');
    const removed = report.findings.find(f => f.subject === 'app -> old-dep');
    expect(added?.kind).toBe('dependency-added');
    expect(removed?.kind).toBe('dependency-removed');
    expect(added?.severity).toBe('medium');
  });

  it('detects exported symbol additions and removals with evidence', () => {
    const base = index(REV_A, {
      symbols: [exportedSym('src/a.ts', 'gone', 'mod.gone')],
    });
    const cur = index(REV_B, {
      symbols: [exportedSym('src/a.ts', 'fresh', 'mod.fresh')],
    });
    const report = deriveArchitectureDrift(base, cur);
    const added = report.findings.find(f => f.kind === 'exported-symbol-added');
    const removed = report.findings.find(
      f => f.kind === 'exported-symbol-removed',
    );
    expect(added?.subject).toBe('src/a.ts|mod.fresh');
    expect(removed?.subject).toBe('src/a.ts|mod.gone');
    expect(removed?.evidence[0]).toMatchObject({
      kind: 'symbol',
      name: 'mod.gone',
      path: 'src/a.ts',
    });
  });

  it('detects newly introduced dependency cycles only', () => {
    const base = index(REV_A, {
      packages: [pkg('a', ['b'], [], REV_A), pkg('b', [], [], REV_A)],
    });
    const cur = index(REV_B, {
      packages: [pkg('a', ['b'], [], REV_B), pkg('b', ['a'], [], REV_B)],
    });
    const report = deriveArchitectureDrift(base, cur);
    const cycles = report.findings.filter(f => f.kind === 'dependency-cycle');
    expect(cycles).toHaveLength(1);
    expect(cycles[0]!.subject).toBe('a->b');
    expect(cycles[0]!.severity).toBe('high');

    // Same cycle in both revisions → no finding.
    const same = deriveArchitectureDrift(
      cur,
      index(REV_B, {
        packages: [pkg('a', ['b'], [], REV_B), pkg('b', ['a'], [], REV_B)],
      }),
    );
    expect(
      same.findings.filter(f => f.kind === 'dependency-cycle'),
    ).toHaveLength(0);
  });

  it('does not report cycles through external (non-package) deps', () => {
    const cur = index(REV_B, {
      packages: [pkg('app', ['ext-a'], [], REV_B)],
    });
    const report = deriveArchitectureDrift(index(REV_A), cur);
    expect(
      report.findings.filter(f => f.kind === 'dependency-cycle'),
    ).toHaveLength(0);
  });
});

describe('driftToDrafts / deriveDriftRecommendations', () => {
  it('produces stable dedupe keys stamped against the current revision', () => {
    const base = index(REV_A, { packages: [pkg('old', [], [], REV_A)] });
    const cur = index(REV_B, { packages: [pkg('new', [], [], REV_B)] });
    const { report, recommendations } = deriveDriftRecommendations(base, cur, {
      now: () => new Date('2026-01-01T00:00:00Z'),
    });
    expect(report.findings.length).toBeGreaterThan(0);
    const rec = recommendations.find(r => r.kind === 'architecture-drift');
    expect(rec).toBeDefined();
    expect(rec!.sourceRevision).toBe(REV_B);
    expect(rec!.dedupeKey).toMatch(
      /^architecture-drift:package-(added|removed):/,
    );
    expect(rec!.rationale).toContain(REV_A.slice(0, 12));
    expect(rec!.rationale).toContain(REV_B.slice(0, 12));
    expect(rec!.status).toBe('open');
  });

  it('drafts carry finding evidence through unchanged', () => {
    const base = index(REV_A);
    const cur = index(REV_B, {
      packages: [pkg('app', ['react'], [], REV_B)],
    });
    const report = deriveArchitectureDrift(base, cur);
    const drafts = driftToDrafts(report, cur);
    const dep = drafts.find(d => d.dedupeKey.includes('app -> react'));
    expect(dep?.evidence).toEqual([
      {
        kind: 'package',
        name: 'app',
        path: 'packages/app/package.json',
      },
      { kind: 'package', name: 'react', detail: 'declared dependency' },
    ]);
  });
});
