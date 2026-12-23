import { describe, expect, it } from 'vitest';
import { baseVersion, createOsvClient } from './osv';

describe('baseVersion', () => {
  it('extracts a concrete version from semver ranges', () => {
    expect(baseVersion('^4.17.20')).toBe('4.17.20');
    expect(baseVersion('~1.2.3')).toBe('1.2.3');
    expect(baseVersion('>=2.0.0 <3.0.0')).toBe('2.0.0');
    expect(baseVersion('latest')).toBeUndefined();
    expect(baseVersion(undefined)).toBeUndefined();
  });
});

describe('createOsvClient', () => {
  it('maps OSV vulns to advisories and sends the version when given', async () => {
    const calls: { url: string; body: unknown }[] = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(
        JSON.stringify({
          vulns: [
            {
              id: 'GHSA-1',
              summary: 'bad',
              severity: [{ type: 'CVSS_V3', score: '7.5' }],
              references: [{ url: 'https://example.com/adv' }],
            },
          ],
        }),
        { status: 200 },
      );
    };
    const client = createOsvClient({
      endpoint: 'https://osv.test/',
      fetchImpl,
    });
    const hits = await client.query('lodash', '4.17.20');
    expect(hits).toEqual([
      {
        id: 'GHSA-1',
        summary: 'bad',
        severity: 'HIGH',
        score: 7.5,
        url: 'https://example.com/adv',
      },
    ]);
    expect(calls[0]!.url).toBe('https://osv.test/v1/query');
    expect(calls[0]!.body).toEqual({
      package: { name: 'lodash', ecosystem: 'npm' },
      version: '4.17.20',
    });
  });

  it('returns empty on feed errors and non-OK responses', async () => {
    const failing: typeof fetch = async () => {
      throw new Error('network down');
    };
    expect(await createOsvClient({ fetchImpl: failing }).query('x')).toEqual(
      [],
    );
    const notOk: typeof fetch = async () =>
      new Response('err', { status: 500 });
    expect(await createOsvClient({ fetchImpl: notOk }).query('x')).toEqual([]);
  });
});
