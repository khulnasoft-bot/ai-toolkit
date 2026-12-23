#!/usr/bin/env node
/**
 * Verification-check cache benchmark (roadmap Phase 5).
 *
 * Composes the real production path — `createVerificationService` +
 * `RemoteCache` over a filesystem `ObjectStore` (the same stack
 * `apps/worker` wires via `AITK_VERIFICATION_CACHE=1`) — against a fake
 * `WorkspacePort` whose `exec` simulates per-check latency, then measures
 * cache hit rate and wall-clock / simulated-work time across scenarios:
 *
 *   cold      first verify of a candidate  → all cacheable checks exec
 *   warm      identical candidate again   → all cacheable checks hit
 *   changed   different tree sha           → all cacheable checks miss
 *   tenant    different projectId          → all cacheable checks miss
 *
 * Prereqs (dist builds must exist):
 *   pnpm --filter @ai-toolkit/verification-service build
 *   pnpm --filter @ai-toolkit/platform-object-store build
 *
 * Env:
 *   AITK_BENCH_EXEC_MS   simulated latency per check exec (default 150)
 *   AITK_BENCH_CHECKS    number of cacheable checks (default 5)
 *   AITK_BENCH_STORE     object-store root (default: fresh tmp dir)
 *   AITK_BENCH_OUT       write JSON report to path ('-' = stdout only)
 *
 * Exit code is non-zero if the warm run does not hit 100% of cacheable
 * checks or if the changed-candidate / cross-tenant runs fail to miss
 * (i.e. the cache served stale or cross-tenant data).
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = rel => path.join(root, rel, 'dist', 'index.mjs');

const { createVerificationService } = await import(
  dist('services/verification-service')
);
const { createFsObjectStore, createRemoteCache } = await import(
  dist('packages/platform/object-store')
);

const EXEC_MS = Number(process.env.AITK_BENCH_EXEC_MS ?? 150);
const CHECK_COUNT = Math.max(1, Number(process.env.AITK_BENCH_CHECKS ?? 5));
const STORE_ROOT =
  process.env.AITK_BENCH_STORE ??
  mkdtempSync(path.join(tmpdir(), 'aitk-cache-bench-'));

const store = createFsObjectStore({ root: STORE_ROOT });
const caches = new Map();
const cacheForTenant = tenantId => {
  let c = caches.get(tenantId);
  if (!c) {
    c = createRemoteCache({ store, tenantId });
    caches.set(tenantId, c);
  }
  return c;
};

const policy = {
  policyVersion: 'bench-policy-1',
  checks: [
    ...Array.from({ length: CHECK_COUNT }, (_, i) => ({
      id: `check-${i}`,
      command: `build-step-${i}`,
      tool: 'bench',
      toolVersion: '1.0',
      cacheable: true,
    })),
    // Non-cacheable control: must exec on every run.
    { id: 'flaky', command: 'curl status.example.com', tool: 'bench' },
  ],
};

const svc = createVerificationService({
  policy,
  verifierIdentity: 'cache-bench',
  cacheForTenant,
});

/** Fake workspace: exec sleeps EXEC_MS (simulated build latency) and
 *  records each call; candidateIdentity returns the scenario's identity. */
function workspace(treeSha) {
  const execs = [];
  return {
    execs,
    port: {
      backend: 'git-worktree',
      root: '/tmp/bench-ws',
      async exec(command) {
        execs.push(command);
        await new Promise(r => setTimeout(r, EXEC_MS));
        return {
          exitCode: 0,
          stdout: '',
          stderr: '',
          durationMs: EXEC_MS,
          timedOut: false,
        };
      },
      async readFile() {
        return '';
      },
      async writeFile() {},
      async listDir() {
        return [];
      },
      async applyPatch() {},
      async candidateIdentity() {
        return {
          baseSha: 'base',
          treeSha,
          patchSha256: 'p',
          changedPaths: ['a.txt'],
          patch: '',
        };
      },
      async destroy() {},
    },
  };
}

const task = projectId => ({
  schemaVersion: '1.0',
  taskId: 'task_bench',
  projectId,
  repository: {
    repositoryId: 'repo_1',
    provider: 'github',
    owner: 'o',
    name: 'r',
    baseSha: 'base',
  },
  objective: 'bench',
  acceptanceCriteria: [],
  status: 'verifying',
  version: 1,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

const candidate = treeSha => ({
  patchSha256: 'p',
  treeSha,
  changedPaths: ['a.txt'],
  artifactId: 'art_1',
});

async function run(name, { projectId, treeSha }) {
  const { port, execs } = workspace(treeSha);
  const started = performance.now();
  const manifest = await svc.verify({
    task: task(projectId),
    workspace: port,
    candidate: candidate(treeSha),
  });
  const wallMs = performance.now() - started;
  const cacheableTotal = CHECK_COUNT;
  const execedCacheable = execs.filter(c => c.startsWith('build-step-')).length;
  return {
    scenario: name,
    projectId,
    treeSha,
    wallMs: Math.round(wallMs * 10) / 10,
    execCalls: execs.length,
    cacheableExeced: execedCacheable,
    cacheableHits: cacheableTotal - execedCacheable,
    hitRate:
      cacheableTotal === 0
        ? null
        : Math.round(
            ((cacheableTotal - execedCacheable) / cacheableTotal) * 1000,
          ) / 10,
    simulatedWorkMs: execs.length * EXEC_MS,
    status: manifest.verification.status,
  };
}

const results = [];
results.push(await run('cold', { projectId: 'proj_a', treeSha: 'tree_1' }));
results.push(await run('warm', { projectId: 'proj_a', treeSha: 'tree_1' }));
results.push(await run('changed', { projectId: 'proj_a', treeSha: 'tree_2' }));
results.push(await run('tenant', { projectId: 'proj_b', treeSha: 'tree_1' }));

const cold = results[0];
const warm = results[1];
const changed = results[2];
const tenant = results[3];

const checksPassed = results.every(r => r.status === 'verified');
const warmAllHit = warm.cacheableHits === CHECK_COUNT;
const changedMissed = changed.cacheableExeced === CHECK_COUNT;
const tenantMissed = tenant.cacheableExeced === CHECK_COUNT;

const summary = {
  config: {
    execMsPerCheck: EXEC_MS,
    cacheableChecks: CHECK_COUNT,
    storeRoot: STORE_ROOT,
  },
  results,
  analysis: {
    warmWallMsSaved: Math.round((cold.wallMs - warm.wallMs) * 10) / 10,
    warmWallMsSavedPct:
      cold.wallMs > 0
        ? Math.round(((cold.wallMs - warm.wallMs) / cold.wallMs) * 1000) / 10
        : null,
    simulatedWorkMsSavedPerWarmRun: (cold.execCalls - warm.execCalls) * EXEC_MS,
    checksPassed,
    warmAllHit,
    changedMissed,
    tenantMissed,
  },
};

const out = process.env.AITK_BENCH_OUT;
if (out === '-') {
  console.log(JSON.stringify(summary, null, 2));
} else {
  console.log('verification check cache benchmark');
  console.log(
    `  checks=${CHECK_COUNT} cacheable + 1 non-cacheable, exec=${EXEC_MS}ms each`,
  );
  for (const r of results) {
    console.log(
      `  ${r.scenario.padEnd(8)} wall=${String(r.wallMs).padStart(8)}ms  ` +
        `execs=${r.execCalls}  hits=${r.cacheableHits}/${CHECK_COUNT} ` +
        `(${r.hitRate}%)  status=${r.status}`,
    );
  }
  console.log(
    `  warm run saved ~${summary.analysis.warmWallMsSaved}ms wall ` +
      `(${summary.analysis.warmWallMsSavedPct}%), ` +
      `${summary.analysis.simulatedWorkMsSavedPerWarmRun}ms simulated work`,
  );
  if (out) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(out, JSON.stringify(summary, null, 2));
    console.log(`  report written to ${out}`);
  }
}

if (!checksPassed || !warmAllHit || !changedMissed || !tenantMissed) {
  console.error('BENCH FAILED — see analysis flags above');
  process.exit(1);
}
