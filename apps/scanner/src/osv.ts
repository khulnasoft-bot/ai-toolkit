import type { SecurityAdvisory } from '@ai-toolkit/platform-intelligence';

/**
 * OSV (osv.dev) advisory client for the scanner's dependency/security
 * watch. One `POST /v1/query` per declared dependency; failures resolve
 * to an empty list so a feed outage never blocks a scan.
 */

export interface OsvClientOptions {
  /** Override for tests/proxied deployments. */
  endpoint?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface OsvVulnerability {
  id: string;
  summary?: string;
  severity?: Array<{ type: string; score: string }>;
  database_specific?: { severity?: string };
  references?: Array<{ type?: string; url?: string }>;
}

/** Extracts a concrete-ish version from a semver range ('^1.2.3' → '1.2.3'). */
export function baseVersion(range: string | undefined): string | undefined {
  if (!range) return undefined;
  const m = range.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/);
  return m?.[0];
}

export interface OsvClient {
  query(name: string, version?: string): Promise<SecurityAdvisory[]>;
}

export function createOsvClient(options: OsvClientOptions = {}): OsvClient {
  const endpoint = (options.endpoint ?? 'https://api.osv.dev').replace(
    /\/$/,
    '',
  );
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;

  return {
    async query(name, version) {
      const body: Record<string, unknown> = {
        package: { name, ecosystem: 'npm' },
      };
      const v = version ?? undefined;
      if (v) body.version = v;
      try {
        const res = await fetchImpl(`${endpoint}/v1/query`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return [];
        const data = (await res.json()) as { vulns?: OsvVulnerability[] };
        return (data.vulns ?? []).map(vuln => {
          const cvss = vuln.severity?.find(s => s.type === 'CVSS_V3');
          const score = cvss ? Number.parseFloat(cvss.score) : undefined;
          return {
            id: vuln.id,
            summary: vuln.summary,
            severity:
              vuln.database_specific?.severity ??
              (score !== undefined && !Number.isNaN(score)
                ? score >= 9
                  ? 'CRITICAL'
                  : score >= 7
                    ? 'HIGH'
                    : score >= 4
                      ? 'MEDIUM'
                      : 'LOW'
                : undefined),
            score:
              score !== undefined && !Number.isNaN(score) ? score : undefined,
            url: vuln.references?.find(r => r.url)?.url,
          };
        });
      } catch {
        return [];
      }
    },
  };
}
