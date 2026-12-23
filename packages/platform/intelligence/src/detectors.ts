import { createId } from '@ai-toolkit/platform-contracts';
import type { RepoIndex } from '@ai-toolkit/platform-repo-index';
import type {
  EngineeringRecommendation,
  EvidenceRef,
  RecommendationConfidence,
  RecommendationKind,
} from './types';

export interface DeriveOptions {
  /** Files larger than this many bytes get an `oversized-file` rec. */
  oversizedBytes?: number;
  /** Cap on emitted recommendations (default 100, highest confidence first). */
  maxRecommendations?: number;
  now?: () => Date;
}

const CODE_LANGUAGES = new Set([
  'typescript',
  'javascript',
  'tsx',
  'jsx',
  'python',
  'rust',
  'go',
]);

const TEST_PATH =
  /(?:^|\/)(?:__tests__|tests?|spec)\/|\.(?:test|spec)\.[a-z]+$|_test\.[a-z]+$|^test_[^/]*$/;

const CONFIDENCE_RANK: Record<RecommendationConfidence, number> = {
  high: 0,
  medium: 1,
  low: 2,
};

function isTestPath(path: string): boolean {
  return TEST_PATH.test(path);
}

/** Root package name of an import specifier ('@scope/pkg/sub' → '@scope/pkg'). */
function packageNameOf(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
}

export interface Draft {
  kind: RecommendationKind;
  dedupeKey: string;
  title: string;
  rationale: string;
  evidence: EvidenceRef[];
  confidence: RecommendationConfidence;
}

/** Sorts drafts by confidence and stamps full recommendation records. */
export function finalizeDrafts(
  index: RepoIndex,
  drafts: Draft[],
  options: { maxRecommendations?: number; now?: () => Date } = {},
): EngineeringRecommendation[] {
  const now = options.now ?? (() => new Date());
  const maxRecommendations = options.maxRecommendations ?? 100;
  const revision = index.commitSha;
  const sorted = [...drafts].sort(
    (a, b) =>
      CONFIDENCE_RANK[a.confidence] - CONFIDENCE_RANK[b.confidence] ||
      a.dedupeKey.localeCompare(b.dedupeKey),
  );
  const stamp = now().toISOString();
  return sorted.slice(0, maxRecommendations).map(d => ({
    recommendationId: createId('rec'),
    repositoryId: index.repositoryId,
    dedupeKey: d.dedupeKey,
    kind: d.kind,
    title: d.title,
    rationale: d.rationale,
    evidence: d.evidence,
    confidence: d.confidence,
    sourceRevision: revision,
    status: 'open' as const,
    createdAt: stamp,
    updatedAt: stamp,
  }));
}

/**
 * Derives evidence-linked recommendations from a `RepoIndex`. Pure and
 * deterministic for a given index — every recommendation's `sourceRevision`
 * is the index commit sha, and evidence refs point at indexed paths/hashes.
 * No side effects: acting on a recommendation is a separate, authorized step.
 */
export function deriveRecommendations(
  index: RepoIndex,
  options: DeriveOptions = {},
): EngineeringRecommendation[] {
  const oversizedBytes = options.oversizedBytes ?? 65_536;
  const maxRecommendations = options.maxRecommendations ?? 100;
  const drafts: Draft[] = [];

  const fileByPath = new Map(index.files.map(f => [f.path, f]));
  const testPaths = new Set(index.tests.map(t => t.path));
  const coveredSubjects = new Set(
    index.tests.map(t => t.subjectPath).filter((p): p is string => !!p),
  );

  // 1. Missing test coverage: exported symbols but no mapped test subject.
  const exportedByFile = new Map<string, number>();
  for (const sym of index.symbols) {
    if (!sym.exported) continue;
    exportedByFile.set(sym.path, (exportedByFile.get(sym.path) ?? 0) + 1);
  }
  for (const file of index.files) {
    if (
      !CODE_LANGUAGES.has(file.language) ||
      file.generated ||
      file.vendor ||
      isTestPath(file.path) ||
      testPaths.has(file.path) ||
      coveredSubjects.has(file.path)
    ) {
      continue;
    }
    const exported = exportedByFile.get(file.path) ?? 0;
    if (exported === 0) continue;
    drafts.push({
      kind: 'missing-test-coverage',
      dedupeKey: `missing-test:${file.path}`,
      title: `No test coverage mapped for ${file.path}`,
      rationale: `${exported} exported symbol(s) in ${file.path} have no test file mapped to them in the index.`,
      evidence: [
        {
          kind: 'file',
          path: file.path,
          contentHash: file.sha256,
          detail: `${exported} exported symbols`,
        },
      ],
      confidence: 'high',
    });
  }

  // 2. Oversized files.
  for (const file of index.files) {
    if (file.generated || file.vendor || file.sizeBytes <= oversizedBytes) {
      continue;
    }
    drafts.push({
      kind: 'oversized-file',
      dedupeKey: `oversized:${file.path}`,
      title: `${file.path} is ${Math.round(file.sizeBytes / 1024)} KiB`,
      rationale: `File exceeds the ${Math.round(oversizedBytes / 1024)} KiB threshold — consider splitting it.`,
      evidence: [
        {
          kind: 'file',
          path: file.path,
          contentHash: file.sha256,
          detail: `${file.sizeBytes} bytes`,
        },
      ],
      confidence: 'medium',
    });
  }

  // 3. Unresolved internal (relative) imports.
  for (const imp of index.imports) {
    if (imp.toPath || !imp.specifier.startsWith('.')) continue;
    const from = fileByPath.get(imp.fromPath);
    drafts.push({
      kind: 'unresolved-internal-import',
      dedupeKey: `unresolved-import:${imp.fromPath}:${imp.specifier}:${imp.line}`,
      title: `Unresolved import '${imp.specifier}' in ${imp.fromPath}:${imp.line}`,
      rationale: `Relative specifier did not resolve to a repo file — likely a stale path after refactoring.`,
      evidence: [
        {
          kind: 'import',
          path: imp.fromPath,
          name: imp.specifier,
          contentHash: from?.sha256,
          detail: `line ${imp.line}`,
        },
      ],
      confidence: 'high',
    });
  }

  // 4. Declared dependencies never imported.
  const importedPackages = new Set(
    index.imports
      .map(i => i.specifier)
      .filter(s => !s.startsWith('.') && !s.startsWith('/'))
      .map(packageNameOf),
  );
  for (const pkg of index.packages) {
    for (const dep of [...pkg.dependencies, ...pkg.devDependencies]) {
      if (importedPackages.has(dep)) continue;
      drafts.push({
        kind: 'unused-dependency',
        dedupeKey: `unused-dep:${pkg.path}:${dep}`,
        title: `Declared dependency '${dep}' appears unused`,
        rationale: `'${dep}' is declared in ${pkg.path} but no import specifier in the index references it. Dynamic imports or string-based loading may evade detection.`,
        evidence: [
          {
            kind: 'package',
            path: pkg.path,
            name: dep,
            detail: 'declared dependency, zero matching import specifiers',
          },
        ],
        confidence: 'low',
      });
    }
  }

  return finalizeDrafts(index, drafts, {
    maxRecommendations,
    now: options.now,
  });
}
