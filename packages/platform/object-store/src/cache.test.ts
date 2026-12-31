import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createFsObjectStore } from './fs-store';
import { createRemoteCache } from './cache';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { force: true, recursive: true });
});

function setup(tenantId = 'tenant_a') {
  const root = mkdtempSync(join(tmpdir(), 'aitk-cache-'));
  dirs.push(root);
  const store = createFsObjectStore({ root });
  return { store, cache: createRemoteCache({ store, tenantId }) };
}

const key = {
  namespace: 'verification-check',
  toolchain: { node: '20.x', lockfileSha256: 'abc' },
  inputs: { command: 'pnpm test', treeSha: 't1' },
};

describe('remote cache', () => {
  it('roundtrips values keyed by namespace+toolchain+inputs', async () => {
    const { cache } = setup();
    await cache.set(key, { passed: true, ms: 42 }, { producer: 'w1' });
    const hit = await cache.get<{ passed: boolean }>(key);
    expect(hit?.value).toEqual({ passed: true, ms: 42 });
    expect(hit?.producer).toBe('w1');
    expect(hit?.keyHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('misses when any input, toolchain or namespace differs', async () => {
    const { cache } = setup();
    await cache.set(key, 'v1');
    expect(
      await cache.get({
        ...key,
        inputs: { command: 'pnpm test', treeSha: 't2' },
      }),
    ).toBeUndefined();
    expect(
      await cache.get({ ...key, toolchain: { node: '22.x' } }),
    ).toBeUndefined();
    expect(await cache.get({ ...key, namespace: 'other' })).toBeUndefined();
    expect(
      await cache.get({ namespace: 'verification-check' }),
    ).toBeUndefined();
  });

  it('isolates tenants: same key under another tenant misses', async () => {
    const root = mkdtempSync(join(tmpdir(), 'aitk-cache-'));
    dirs.push(root);
    const store = createFsObjectStore({ root });
    const a = createRemoteCache({ store, tenantId: 'tenant_a' });
    const b = createRemoteCache({ store, tenantId: 'tenant_b' });
    await a.set(key, 'secret-a');
    expect(await a.get(key)).toBeDefined();
    expect(await b.get(key)).toBeUndefined();
  });

  it('rejects corrupted envelopes and tampered values as misses', async () => {
    const { store, cache } = setup();
    await cache.set(key, { ok: true });
    // Corrupt the stored envelope bytes directly at the derived key.
    const { createHash } = await import('node:crypto');
    const { canonicalJson } = await import('./cache');
    const keyHash = createHash('sha256')
      .update(
        canonicalJson({
          tenantId: 'tenant_a',
          namespace: key.namespace,
          toolchain: key.toolchain,
          inputs: key.inputs,
        }),
      )
      .digest('hex');
    const tenantSeg = createHash('sha256')
      .update('tenant:tenant_a')
      .digest('hex')
      .slice(0, 16);
    const objectKey = `cache/v1/${tenantSeg}/verification-check/${keyHash}.json`;
    await store.put({ key: objectKey, body: 'not json{{{' });
    expect(await cache.get(key)).toBeUndefined();

    // Valid envelope shape but tampered value digest.
    await store.put({
      key: objectKey,
      body: JSON.stringify({
        schemaVersion: '1.0',
        keyHash,
        key: {
          tenantId: 'tenant_a',
          namespace: key.namespace,
          toolchain: key.toolchain,
          inputs: key.inputs,
        },
        value: { ok: false },
        valueSha256: 'f'.repeat(64),
        createdAt: new Date().toISOString(),
      }),
    });
    expect(await cache.get(key)).toBeUndefined();
  });

  it('rejects expired entries', async () => {
    const { cache } = setup();
    const past = new Date(Date.now() - 1000).toISOString();
    await cache.set(key, 'old', { expiresAt: past });
    expect(await cache.get(key)).toBeUndefined();
    await cache.set(key, 'fresh', {
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect((await cache.get(key))?.value).toBe('fresh');
  });
});

describe('remote cache benchmark (reproducible)', () => {
  it('measures hit rate and throughput on a mixed workload', async () => {
    const { cache } = setup('bench');
    const N = 400;
    const hotKeys = Array.from({ length: 20 }, (_, i) => ({
      namespace: 'bench',
      toolchain: { node: '20.x' },
      inputs: { i },
    }));
    // Seed half the keyspace.
    for (const k of hotKeys.slice(0, 10)) await cache.set(k, { i: k.inputs.i });

    let hits = 0;
    let misses = 0;
    const start = performance.now();
    for (let n = 0; n < N; n++) {
      const k = hotKeys[n % hotKeys.length]!;
      const entry = await cache.get(k);
      if (entry) hits++;
      else misses++;
    }
    const elapsedMs = performance.now() - start;
    const hitRate = hits / N;
    // 10 of 20 keys seeded → deterministic 50% hit rate.
    expect(hitRate).toBeCloseTo(0.5, 5);
    // Sanity bound only — the benchmark records real timings.
    expect(elapsedMs).toBeLessThan(30_000);
    console.log(
      JSON.stringify({
        benchmark: 'remote-cache-mixed',
        ops: N,
        hits,
        misses,
        hitRate,
        elapsedMs: Math.round(elapsedMs * 100) / 100,
        opsPerSec: Math.round((N / elapsedMs) * 1000),
      }),
    );
  });
});

describe('remote cache build-time benchmark (reproducible)', () => {
  /**
   * Models the verification-check cache pattern (roadmap Phase 5 exit
   * criterion): a cache miss pays the full check/build cost, a hit skips
   * it. `simulateCheck` is deterministic CPU work standing in for
   * `workspace.exec(check.command)`.
   */
  function simulateCheck(): void {
    // ~1-3ms of deterministic work per "check".
    let acc = 0;
    for (let i = 0; i < 200_000; i++) acc = (acc + i * 31) % 1_000_003;
    if (acc === -1) throw new Error('unreachable');
  }

  const checkKeys = Array.from({ length: 24 }, (_, i) => ({
    namespace: 'verification-check',
    toolchain: {
      policyVersion: '1.0',
      os: process.platform,
      arch: process.arch,
      node: '20.x',
    },
    inputs: { treeSha: `tree_${i}`, command: 'pnpm test', tool: 'shell' },
  }));

  async function runPass(
    cache: ReturnType<typeof createRemoteCache>,
    populate: boolean,
  ): Promise<{ elapsedMs: number; hits: number; misses: number }> {
    let hits = 0;
    let misses = 0;
    const start = performance.now();
    for (const k of checkKeys) {
      const entry = await cache.get(k);
      if (entry) {
        hits++;
        continue;
      }
      misses++;
      simulateCheck(); // the cost a cache hit avoids
      if (populate) {
        await cache.set(k, { status: 'passed', exitCode: 0 });
      }
    }
    return {
      elapsedMs: performance.now() - start,
      hits,
      misses,
    };
  }

  it('warm cache pass is measurably faster than cold', async () => {
    const { cache } = setup('bench-build');

    // Cold: every key misses, each pays simulateCheck + a set.
    const cold = await runPass(cache, true);
    expect(cold.hits).toBe(0);
    expect(cold.misses).toBe(checkKeys.length);

    // Warm: identical workload, every key hits, zero simulated checks.
    const warm = await runPass(cache, false);
    expect(warm.hits).toBe(checkKeys.length);
    expect(warm.misses).toBe(0);

    const speedup = cold.elapsedMs / Math.max(warm.elapsedMs, 0.001);
    // Sanity bound — timings are machine-dependent; the benchmark records
    // real numbers. A correct cache must still be dramatically faster.
    expect(warm.elapsedMs).toBeLessThan(cold.elapsedMs);
    console.log(
      JSON.stringify({
        benchmark: 'verification-check-cache-cold-vs-warm',
        checks: checkKeys.length,
        coldMs: Math.round(cold.elapsedMs * 100) / 100,
        warmMs: Math.round(warm.elapsedMs * 100) / 100,
        speedup: Math.round(speedup * 100) / 100,
      }),
    );
  });
});
