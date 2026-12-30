import { execSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createControlPlane,
  createPostgresTaskStore,
} from '@ai-toolkit/control-plane';

const dbUrl = process.env.DATABASE_URL;
const describePg = dbUrl ? describe : describe.skip;

function git(cmd: string, cwd: string) {
  return execSync(`git ${cmd}`, { cwd, encoding: 'utf8' }).trim();
}

async function makeRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'aitk-crash-repo-'));
  git('init -q', dir);
  git('config user.email test@test.com', dir);
  git('config user.name Test', dir);
  await writeFile(path.join(dir, 'README.md'), 'hello\n');
  git('add -A', dir);
  git('commit -q -m init', dir);
  return dir;
}

function spawnWorker(env: Record<string, string | undefined>): ChildProcess {
  const entry = path.resolve(import.meta.dirname, '../dist/index.mjs');
  return spawn(process.execPath, [entry], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function waitFor(
  fn: () => Promise<boolean>,
  timeoutMs = 45_000,
  intervalMs = 200,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function submitRequest(sha: string) {
  return {
    schemaVersion: '1.0' as const,
    projectId: 'proj-crash',
    repository: {
      repositoryId: 'repo-crash',
      provider: 'local',
      owner: 'local',
      name: 'crash-repo',
      baseSha: sha,
    },
    objective: 'Create a note file crash-note.txt with content hello',
    acceptanceCriteria: [
      {
        id: 'ac1',
        description: 'file exists',
        verification: 'manual' as const,
      },
    ],
    constraints: { deadlineSeconds: 300 },
  };
}

describePg('C10 worker process crash-resume (e2e)', () => {
  const children: ChildProcess[] = [];
  const temps: string[] = [];

  afterEach(async () => {
    for (const child of children) {
      if (!child.killed) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }
    }
    children.length = 0;
    for (const dir of temps.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('resumes a verifying task after the worker process is SIGKILLed', async () => {
    const store = createPostgresTaskStore({ connectionString: dbUrl! });
    // ensure FK parent rows exist (no store API for org/project/repo).
    const { Pool } = await import('pg');
    const seed = new Pool({ connectionString: dbUrl! });
    try {
      await seed.query(
        `insert into organizations (id, name) values ('org_crash','crash') on conflict do nothing;
           insert into projects (id, organization_id, name) values ('proj-crash','org_crash','crash') on conflict do nothing;
           insert into repositories (id, project_id, provider, external_id, default_branch)
             values ('repo-crash','proj-crash','local','local/repo-crash','main') on conflict do nothing;`,
      );
    } finally {
      await seed.end();
    }
    const control = createControlPlane({ store });
    const repo = await makeRepo();
    temps.push(repo);

    const sha = git('rev-parse HEAD', repo);
    const { task } = await control.submitTask(submitRequest(sha));

    // First worker: slow verification check holds it in `verifying`.
    const slow = spawnWorker({
      DATABASE_URL: dbUrl!,
      AITK_MODEL_PROVIDER: 'fake',
      AITK_REPOSITORY_PATHS: JSON.stringify({ 'repo-crash': repo }),
      AITK_WORKER_ID: `crash-a-${Date.now()}`,
      AITK_WORKER_POLL_MS: '200',
      AITK_WORKER_CONCURRENCY: '1',
      AITK_VERIFICATION_CHECKS: JSON.stringify([
        { id: 'slow', command: 'sleep 300', timeoutMs: 300_000 },
      ]),
    });
    children.push(slow);
    let slowErr = '';
    slow.stderr?.on('data', d => (slowErr += String(d)));
    slow.stdout?.on('data', () => {});

    await waitFor(async () => {
      const row = await store.get(task.taskId);
      return row?.task.status === 'verifying';
    }, 45_000);

    // Hard-kill mid-verification (simulates process crash / OOM).
    slow.kill('SIGKILL');
    await new Promise<void>(resolve => slow.once('exit', () => resolve()));

    const afterKill = (await store.get(task.taskId))!;
    expect([
      'verifying',
      'running',
      'planning',
      'queued',
      'validating',
    ]).toContain(afterKill.task.status);
    expect(afterKill.task.status).not.toBe('failed');

    // Second worker: fast checks — must reclaim and finish.
    const fast = spawnWorker({
      DATABASE_URL: dbUrl!,
      AITK_MODEL_PROVIDER: 'fake',
      AITK_REPOSITORY_PATHS: JSON.stringify({ 'repo-crash': repo }),
      AITK_WORKER_ID: `crash-b-${Date.now()}`,
      AITK_WORKER_POLL_MS: '200',
      AITK_WORKER_CONCURRENCY: '1',
      AITK_VERIFICATION_CHECKS: JSON.stringify([
        { id: 'fast', command: 'node -e "process.exit(0)"', timeoutMs: 10_000 },
      ]),
    });
    children.push(fast);
    let fastErr = '';
    fast.stderr?.on('data', d => (fastErr += String(d)));
    fast.stdout?.on('data', () => {});

    await waitFor(async () => {
      const row = await store.get(task.taskId);
      return row?.task.status === 'verified' || row?.task.status === 'failed';
    }, 60_000);

    const final = (await store.get(task.taskId))!;
    if (final.task.status !== 'verified') {
      // eslint-disable-next-line no-console
      console.error('slow stderr:\n' + slowErr);
      // eslint-disable-next-line no-console
      console.error('fast stderr:\n' + fastErr);
    }
    expect(final.task.status).toBe('verified');

    const artifacts = await store.listArtifacts(task.taskId);
    const manifestArtifact = artifacts.find(
      (a: any) => a.kind === 'verification-manifest',
    );
    expect(manifestArtifact).toBeTruthy();
    const manifest = JSON.parse(manifestArtifact!.content!);
    expect(manifest?.candidate?.patchSha256).toBeTruthy();
    // signature/verifier identity present
    expect(
      manifest?.signature?.algorithm || manifest?.verifier?.identity,
    ).toBeTruthy();

    await store.close();
  }, 120_000);

  it('resumes a task after the worker is SIGKILLed mid-agent-run', async () => {
    const store = createPostgresTaskStore({ connectionString: dbUrl! });
    const { Pool } = await import('pg');
    const seed = new Pool({ connectionString: dbUrl! });
    try {
      await seed.query(
        `insert into organizations (id, name) values ('org_crash','crash') on conflict do nothing;
           insert into projects (id, organization_id, name) values ('proj-crash','org_crash','crash') on conflict do nothing;
           insert into repositories (id, project_id, provider, external_id, default_branch)
             values ('repo-crash','proj-crash','local','local/repo-crash','main') on conflict do nothing;`,
      );
    } finally {
      await seed.end();
    }
    const control = createControlPlane({ store });
    const repo = await makeRepo();
    temps.push(repo);

    const sha = git('rev-parse HEAD', repo);
    const { task } = await control.submitTask(submitRequest(sha));

    // First worker: AITK_CRASH_AT=model_call makes it SIGKILL itself inside
    // the agent run — after the task is `running` but before any tool call,
    // candidate commit, or verification evidence exists.
    const crashed = spawnWorker({
      DATABASE_URL: dbUrl!,
      AITK_MODEL_PROVIDER: 'fake',
      AITK_REPOSITORY_PATHS: JSON.stringify({ 'repo-crash': repo }),
      AITK_WORKER_ID: `crash-mid-${Date.now()}`,
      AITK_WORKER_POLL_MS: '200',
      AITK_WORKER_CONCURRENCY: '1',
      AITK_CRASH_AT: 'model_call',
      AITK_VERIFICATION_CHECKS: JSON.stringify([
        { id: 'fast', command: 'node -e "process.exit(0)"', timeoutMs: 10_000 },
      ]),
    });
    children.push(crashed);
    let crashErr = '';
    crashed.stderr?.on('data', d => (crashErr += String(d)));
    crashed.stdout?.on('data', () => {});

    await waitFor(async () => {
      const row = await store.get(task.taskId);
      return row?.task.status === 'running';
    }, 45_000);
    // The worker kills itself on the first model_call; wait for exit.
    await Promise.race([
      new Promise<void>(resolve => crashed.once('exit', () => resolve())),
      new Promise<void>(resolve => setTimeout(resolve, 15_000)),
    ]);
    expect(crashed.signalCode === 'SIGKILL' || crashed.exitCode !== null).toBe(
      true,
    );

    const afterKill = (await store.get(task.taskId))!;
    expect(afterKill.task.status).toBe('running');
    expect(afterKill.task.status).not.toBe('failed');

    // Second worker (no crash hook) must reclaim the stranded task and
    // drive it to `verified` — agent runs memoize/replay per plan step.
    const resumed = spawnWorker({
      DATABASE_URL: dbUrl!,
      AITK_MODEL_PROVIDER: 'fake',
      AITK_REPOSITORY_PATHS: JSON.stringify({ 'repo-crash': repo }),
      AITK_WORKER_ID: `crash-mid-b-${Date.now()}`,
      AITK_WORKER_POLL_MS: '200',
      AITK_WORKER_CONCURRENCY: '1',
      AITK_VERIFICATION_CHECKS: JSON.stringify([
        { id: 'fast', command: 'node -e "process.exit(0)"', timeoutMs: 10_000 },
      ]),
    });
    children.push(resumed);
    let resumeErr = '';
    resumed.stderr?.on('data', d => (resumeErr += String(d)));
    resumed.stdout?.on('data', () => {});

    await waitFor(async () => {
      const row = await store.get(task.taskId);
      return row?.task.status === 'verified' || row?.task.status === 'failed';
    }, 60_000);

    const final = (await store.get(task.taskId))!;
    if (final.task.status !== 'verified') {
      // eslint-disable-next-line no-console
      console.error('crash stderr:\n' + crashErr);
      // eslint-disable-next-line no-console
      console.error('resume stderr:\n' + resumeErr);
    }
    expect(final.task.status).toBe('verified');

    const artifacts = await store.listArtifacts(task.taskId);
    expect(artifacts.some((a: any) => a.kind === 'verification-manifest')).toBe(
      true,
    );

    await store.close();
  }, 120_000);
});
