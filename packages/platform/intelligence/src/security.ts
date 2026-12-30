import type { RepoIndex } from '@ai-toolkit/platform-repo-index';
import { finalizeDrafts, type Draft } from './detectors';
import type { EngineeringRecommendation } from './types';

/**
 * A security advisory as reported by an external feed (OSV, GHSA, …).
 * The intelligence package stays feed-agnostic — callers query their
 * source of truth and pass results in.
 */
export interface SecurityAdvisory {
  /** Feed-assigned id (e.g. `GHSA-…`, `CVE-…`). */
  id: string;
  summary?: string;
  /** Human severity label when the feed provides one (e.g. "HIGH"). */
  severity?: string;
  /** Numeric CVSS-ish score in [0,10] when available. */
  score?: number;
  url?: string;
}

const SEVERE_LABELS = new Set(['critical', 'high']);

function advisoryConfidence(
  advisories: SecurityAdvisory[],
): Draft['confidence'] {
  const severe = advisories.some(
    a =>
      (typeof a.score === 'number' && a.score >= 7) ||
      (a.severity ? SEVERE_LABELS.has(a.severity.toLowerCase()) : false),
  );
  return severe ? 'high' : 'medium';
}

/**
 * Derives `security-advisory` recommendations: one per declared
 * dependency that has at least one known advisory. `advisories` maps a
 * dependency name to its advisories (empty/absent = clean). Pure — the
 * caller owns feed queries and decides which deps to look up.
 *
 * Dedupe key is per dependency (`security-advisory:<name>`), so a newly
 * disclosed advisory refreshes the existing recommendation's evidence on
 * the next scan instead of duplicating it.
 */
export function deriveSecurityRecommendations(
  index: RepoIndex,
  advisories: ReadonlyMap<string, SecurityAdvisory[]>,
  options: { maxRecommendations?: number; now?: () => Date } = {},
): EngineeringRecommendation[] {
  // dep name → declaring manifests (path + declared range).
  const declaring = new Map<
    string,
    { path: string; version?: string; contentHash?: string }[]
  >();
  for (const pkg of index.packages) {
    const names = new Set([...pkg.dependencies, ...pkg.devDependencies]);
    const file = index.files.find(f => f.path === pkg.provenance.sourcePath);
    for (const dep of names) {
      const list = declaring.get(dep) ?? [];
      list.push({
        path:
          pkg.provenance.sourcePath ??
          (pkg.path ? `${pkg.path}/package.json` : 'package.json'),
        version: pkg.dependencyVersions?.[dep],
        contentHash: file?.sha256,
      });
      declaring.set(dep, list);
    }
  }

  const drafts: Draft[] = [];
  for (const [dep, list] of declaring) {
    const hits = advisories.get(dep);
    if (!hits || hits.length === 0) continue;
    drafts.push({
      kind: 'security-advisory',
      dedupeKey: `security-advisory:${dep}`,
      title: `'${dep}' has ${hits.length} known security advisor${
        hits.length === 1 ? 'y' : 'ies'
      }`,
      rationale:
        `Declared in ${list.length} manifest(s) with known advisories ` +
        `(${hits
          .map(h => h.id)
          .slice(0, 5)
          .join(', ')}${
          hits.length > 5 ? ', …' : ''
        }). Upgrade or pin to a fixed version and re-scan.`,
      evidence: [
        ...hits.slice(0, 10).map(h => ({
          kind: 'package' as const,
          name: dep,
          detail: `${h.id}${h.severity ? ` (${h.severity})` : ''}${
            h.summary ? ` — ${h.summary.slice(0, 120)}` : ''
          }${h.url ? ` ${h.url}` : ''}`,
        })),
        ...list.slice(0, 5).map(l => ({
          kind: 'package' as const,
          path: l.path,
          name: dep,
          contentHash: l.contentHash,
          detail: l.version ? `declared ${l.version}` : 'declared',
        })),
      ],
      confidence: advisoryConfidence(hits),
    });
  }

  return finalizeDrafts(index, drafts, options);
}
