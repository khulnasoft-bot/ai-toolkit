import type {
  PackageNode,
  RepoIndex,
  SymbolEntry,
} from '@ai-toolkit/platform-repo-index';
import { finalizeDrafts, type Draft } from './detectors';
import type { EngineeringRecommendation, EvidenceRef } from './types';

/**
 * Architecture drift (roadmap Phase 7): diffs two `RepoIndex` snapshots of
 * the same repository — typically consecutive scheduled scans — and reports
 * structural changes: package membership, dependency edges, exported API
 * surface, and newly introduced dependency cycles.
 *
 * Pure and deterministic: same (baseline, current) pair always yields the
 * same findings. Drift findings convert to `architecture-drift`
 * recommendations via `driftToDrafts`, so they inherit the evidence,
 * dedupe-key and human-disposition machinery of the recommendation store.
 */

export type DriftFindingKind =
  | 'package-added'
  | 'package-removed'
  | 'dependency-added'
  | 'dependency-removed'
  | 'exported-symbol-added'
  | 'exported-symbol-removed'
  | 'dependency-cycle';

export type DriftSeverity = 'info' | 'low' | 'medium' | 'high';

export interface DriftFinding {
  kind: DriftFindingKind;
  /** Stable subject for dedupe keys (package name, `a -> b`, symbol key, cycle key). */
  subject: string;
  title: string;
  detail: string;
  severity: DriftSeverity;
  evidence: EvidenceRef[];
}

export interface ArchitectureDriftReport {
  repositoryId: string;
  baselineRevision: string;
  currentRevision: string;
  generatedAt: string;
  findings: DriftFinding[];
  /** Exact per-kind counts (findings themselves are capped). */
  summary: Record<DriftFindingKind, number>;
}

const MAX_FINDINGS_PER_KIND = 50;
const MAX_CYCLE_FINDINGS = 10;

const EMPTY_SUMMARY: Record<DriftFindingKind, number> = {
  'package-added': 0,
  'package-removed': 0,
  'dependency-added': 0,
  'dependency-removed': 0,
  'exported-symbol-added': 0,
  'exported-symbol-removed': 0,
  'dependency-cycle': 0,
};

function manifestPath(pkg: PackageNode): string | undefined {
  return pkg.provenance?.sourcePath;
}

/** package name -> declared dependency names (deps + dev merged, deduped). */
function dependencyEdges(index: RepoIndex): Map<string, Set<string>> {
  const edges = new Map<string, Set<string>>();
  for (const pkg of index.packages) {
    edges.set(pkg.name, new Set([...pkg.dependencies, ...pkg.devDependencies]));
  }
  return edges;
}

/** Exported-symbol identity: path + qualified (or plain) name. */
function symbolKey(sym: SymbolEntry): string {
  return `${sym.path}|${sym.qualifiedName ?? sym.name}`;
}

function exportedSymbols(index: RepoIndex): Map<string, SymbolEntry> {
  const out = new Map<string, SymbolEntry>();
  for (const sym of index.symbols) {
    if (sym.exported) out.set(symbolKey(sym), sym);
  }
  return out;
}

/**
 * Elementary cycles in the internal package dependency graph, normalized
 * (rotated to the lexicographically smallest member) so the same cycle is
 * reported identically regardless of traversal order.
 */
function dependencyCycles(index: RepoIndex): Set<string> {
  const packages = new Set(index.packages.map(p => p.name));
  const adj = new Map<string, string[]>();
  for (const [from, deps] of dependencyEdges(index)) {
    adj.set(from, [...deps].filter(d => packages.has(d)).sort());
  }

  const cycles = new Set<string>();
  const visit = (start: string): void => {
    const stack: string[] = [];
    const onStack = new Set<string>();
    const dfs = (node: string): void => {
      stack.push(node);
      onStack.add(node);
      for (const next of adj.get(node) ?? []) {
        if (next === start && stack.length > 1) {
          const cycle = [...stack].sort();
          cycles.add(cycle.join('->'));
        } else if (!onStack.has(next) && next >= start) {
          // Only explore nodes >= start: each cycle is discovered once,
          // from its smallest member, bounding the search.
          dfs(next);
        }
      }
      stack.pop();
      onStack.delete(node);
    };
    dfs(start);
  };
  for (const name of [...packages].sort()) visit(name);
  return cycles;
}

function pushFinding(
  findings: DriftFinding[],
  counts: Record<DriftFindingKind, number>,
  finding: DriftFinding,
): void {
  counts[finding.kind] += 1;
  const cap =
    finding.kind === 'dependency-cycle'
      ? MAX_CYCLE_FINDINGS
      : MAX_FINDINGS_PER_KIND;
  if (findings.filter(f => f.kind === finding.kind).length < cap) {
    findings.push(finding);
  }
}

/**
 * Diffs `baseline` (previous scan) against `current`. Findings are sorted
 * deterministically by kind then subject. Revisions are stamped from the
 * indexes themselves — callers must not pass indexes of different
 * repositories.
 */
export function deriveArchitectureDrift(
  baseline: RepoIndex,
  current: RepoIndex,
): ArchitectureDriftReport {
  const findings: DriftFinding[] = [];
  const counts = { ...EMPTY_SUMMARY };

  const basePkgs = new Map(baseline.packages.map(p => [p.name, p]));
  const curPkgs = new Map(current.packages.map(p => [p.name, p]));

  for (const name of [...curPkgs.keys()].sort()) {
    if (basePkgs.has(name)) continue;
    const pkg = curPkgs.get(name)!;
    pushFinding(findings, counts, {
      kind: 'package-added',
      subject: name,
      title: `Package added: ${name}`,
      detail: `New package manifest at ${pkg.path || '(root)'} between ${baseline.commitSha.slice(0, 12)} and ${current.commitSha.slice(0, 12)}.`,
      severity: 'low',
      evidence: manifestPath(pkg)
        ? [{ kind: 'package', name, path: manifestPath(pkg) }]
        : [{ kind: 'package', name }],
    });
  }
  for (const name of [...basePkgs.keys()].sort()) {
    if (curPkgs.has(name)) continue;
    const pkg = basePkgs.get(name)!;
    pushFinding(findings, counts, {
      kind: 'package-removed',
      subject: name,
      title: `Package removed: ${name}`,
      detail: `Package ${name} existed at ${baseline.commitSha.slice(0, 12)} but not at ${current.commitSha.slice(0, 12)}.`,
      severity: 'low',
      evidence: [{ kind: 'package', name }],
    });
  }

  const baseDeps = dependencyEdges(baseline);
  const curDeps = dependencyEdges(current);
  const depSubjects = new Set<string>();
  for (const map of [baseDeps, curDeps]) {
    for (const [from, deps] of map) {
      for (const to of deps) depSubjects.add(`${from} -> ${to}`);
    }
  }
  for (const subject of [...depSubjects].sort()) {
    const [from, to] = subject.split(' -> ');
    const was = baseDeps.get(from!)?.has(to!);
    const now = curDeps.get(from!)?.has(to!);
    if (was === now) continue;
    const pkg = (was ? basePkgs : curPkgs).get(from!) ?? curPkgs.get(from!);
    const evidence: EvidenceRef[] = [
      { kind: 'package', name: from },
      { kind: 'package', name: to, detail: 'declared dependency' },
    ];
    const mp = pkg ? manifestPath(pkg) : undefined;
    if (mp) evidence[0] = { ...evidence[0]!, path: mp };
    pushFinding(findings, counts, {
      kind: now ? 'dependency-added' : 'dependency-removed',
      subject,
      title: now
        ? `New dependency: ${from} -> ${to}`
        : `Dependency removed: ${from} -> ${to}`,
      detail: now
        ? `${from} now declares a dependency on ${to}.`
        : `${from} no longer declares a dependency on ${to}.`,
      severity: now ? 'medium' : 'low',
      evidence,
    });
  }

  const baseSyms = exportedSymbols(baseline);
  const curSyms = exportedSymbols(current);
  const symSubjects = new Set([...baseSyms.keys(), ...curSyms.keys()]);
  for (const key of [...symSubjects].sort()) {
    const was = baseSyms.get(key);
    const now = curSyms.get(key);
    if (!!was === !!now) continue;
    const sym = (now ?? was)!;
    pushFinding(findings, counts, {
      kind: now ? 'exported-symbol-added' : 'exported-symbol-removed',
      subject: key,
      title: now
        ? `Exported symbol added: ${sym.qualifiedName ?? sym.name}`
        : `Exported symbol removed: ${sym.qualifiedName ?? sym.name}`,
      detail: `${sym.path}:${sym.startLine}-${sym.endLine} ${now ? 'gained' : 'lost'} an exported ${sym.kind} between revisions.`,
      severity: now ? 'low' : 'medium',
      evidence: [
        {
          kind: 'symbol',
          name: sym.qualifiedName ?? sym.name,
          path: sym.path,
          detail: `lines ${sym.startLine}-${sym.endLine}`,
        },
      ],
    });
  }

  const baseCycles = dependencyCycles(baseline);
  const curCycles = dependencyCycles(current);
  for (const cycle of [...curCycles].sort()) {
    if (baseCycles.has(cycle)) continue;
    pushFinding(findings, counts, {
      kind: 'dependency-cycle',
      subject: cycle,
      title: `New dependency cycle: ${cycle}`,
      detail: `Package dependency cycle ${cycle} present at ${current.commitSha.slice(0, 12)} but not at ${baseline.commitSha.slice(0, 12)}.`,
      severity: 'high',
      evidence: cycle
        .split('->')
        .map(name => ({ kind: 'package' as const, name })),
    });
  }

  findings.sort(
    (a, b) =>
      a.kind.localeCompare(b.kind) || a.subject.localeCompare(b.subject),
  );

  return {
    repositoryId: current.repositoryId,
    baselineRevision: baseline.commitSha,
    currentRevision: current.commitSha,
    generatedAt: new Date().toISOString(),
    findings,
    summary: counts,
  };
}

const SEVERITY_CONFIDENCE = {
  high: 'high',
  medium: 'medium',
  low: 'low',
  info: 'low',
} as const;

/**
 * Converts drift findings into recommendation drafts stamped against the
 * *current* index revision. Dedupe keys are stable per finding subject, so
 * re-scans refresh evidence without duplicating or losing dispositions.
 */
export function driftToDrafts(
  report: ArchitectureDriftReport,
  index: RepoIndex,
): Draft[] {
  return report.findings.map(f => ({
    kind: 'architecture-drift' as const,
    dedupeKey: `architecture-drift:${f.kind}:${f.subject}`,
    title: f.title,
    rationale:
      `${f.detail} (drift ${report.baselineRevision.slice(0, 12)} -> ` +
      `${report.currentRevision.slice(0, 12)})`,
    evidence: f.evidence,
    confidence: SEVERITY_CONFIDENCE[f.severity],
  }));
}

/** Derive drift and finalize it into storable recommendations in one step. */
export function deriveDriftRecommendations(
  baseline: RepoIndex,
  current: RepoIndex,
  options: { maxRecommendations?: number; now?: () => Date } = {},
): {
  report: ArchitectureDriftReport;
  recommendations: EngineeringRecommendation[];
} {
  const report = deriveArchitectureDrift(baseline, current);
  const recommendations = finalizeDrafts(
    current,
    driftToDrafts(report, current),
    options,
  );
  return { report, recommendations };
}
