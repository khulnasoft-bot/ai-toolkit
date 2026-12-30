import { describe, expect, it } from 'vitest';
import type { EventEnvelope, TaskSpec } from '@ai-toolkit/platform-contracts';
import type { StoredTask } from './task-store';
import { computeProjectMetrics, computeTaskMetrics } from './metrics';

function makeTask(taskId: string, status: TaskSpec['status']): TaskSpec {
  return {
    schemaVersion: '1.0',
    taskId,
    projectId: 'proj_m',
    repository: {
      repositoryId: 'repo_m',
      provider: 'git',
      owner: 'o',
      name: 'r',
      baseSha: 'a'.repeat(40),
    },
    objective: 'obj',
    acceptanceCriteria: [],
    status,
    version: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function makeEvent(
  taskId: string,
  eventType: string,
  occurredAt: string,
  payload: Record<string, unknown> = {},
): EventEnvelope {
  return {
    eventId: `evt_${taskId}_${eventType}_${occurredAt}`,
    eventType,
    schemaVersion: '1.0',
    occurredAt,
    aggregateType: 'task',
    aggregateId: taskId,
    correlationId: 'corr',
    producer: { service: 'test', identity: 't' },
    payload,
  };
}

function stored(
  taskId: string,
  status: TaskSpec['status'],
  events: EventEnvelope[],
): StoredTask {
  return { task: makeTask(taskId, status), events };
}

describe('computeTaskMetrics', () => {
  it('measures terminal duration, repair cycles, and verification outcomes', () => {
    const t = computeTaskMetrics(
      stored('task_a', 'completed', [
        makeEvent('task_a', 'task.submitted', '2026-01-01T00:00:00.000Z'),
        makeEvent('task_a', 'task.started', '2026-01-01T00:00:05.000Z', {
          repair: { cycle: 1 },
        }),
        makeEvent(
          'task_a',
          'task.changes_requested',
          '2026-01-01T00:01:00.000Z',
          {
            repair: { cycle: 2 },
          },
        ),
        makeEvent(
          'task_a',
          'verification.completed',
          '2026-01-01T00:02:00.000Z',
          {
            verificationStatus: 'failed',
          },
        ),
        makeEvent(
          'task_a',
          'verification.completed',
          '2026-01-01T00:03:00.000Z',
          {
            verificationStatus: 'verified',
          },
        ),
        makeEvent('task_a', 'candidate.verified', '2026-01-01T00:03:01.000Z'),
        makeEvent('task_a', 'draft_pr.created', '2026-01-01T00:04:00.000Z'),
        makeEvent('task_a', 'task.step.completed', '2026-01-01T00:03:30.000Z'),
      ]),
    );
    expect(t.durationMs).toBe(4 * 60 * 1000);
    expect(t.repairCycles).toBe(2);
    expect(t.verificationRuns).toBe(2);
    expect(t.verificationPasses).toBe(1);
    expect(t.verified).toBe(true);
    expect(t.published).toBe(true);
    expect(t.stepsCompleted).toBe(1);
  });

  it('omits duration for non-terminal tasks', () => {
    const t = computeTaskMetrics(
      stored('task_b', 'running', [
        makeEvent('task_b', 'task.submitted', '2026-01-01T00:00:00.000Z'),
        makeEvent('task_b', 'task.started', '2026-01-01T00:00:05.000Z'),
      ]),
    );
    expect(t.durationMs).toBeUndefined();
    expect(t.published).toBe(false);
  });
});

describe('computeProjectMetrics', () => {
  it('aggregates per-project totals with methodology', () => {
    const report = computeProjectMetrics(
      'proj_m',
      [
        stored('t1', 'completed', [
          makeEvent('t1', 'task.submitted', '2026-01-01T00:00:00.000Z'),
          makeEvent('t1', 'draft_pr.created', '2026-01-01T00:10:00.000Z'),
        ]),
        stored('t2', 'failed', [
          makeEvent('t2', 'task.submitted', '2026-01-01T01:00:00.000Z'),
          makeEvent('t2', 'task.failed', '2026-01-01T01:05:00.000Z'),
        ]),
        stored('t3', 'running', [
          makeEvent('t3', 'task.submitted', '2026-01-01T02:00:00.000Z'),
        ]),
      ],
      '2026-01-02T00:00:00.000Z',
    );

    expect(report.projectId).toBe('proj_m');
    expect(report.tasks).toBe(3);
    expect(report.byStatus).toEqual({ completed: 1, failed: 1, running: 1 });
    expect(report.terminalTasks).toBe(2);
    expect(report.publishedTasks).toBe(1);
    expect(report.failedTasks).toBe(1);
    expect(report.avgDurationMs).toBe(7.5 * 60 * 1000);
    expect(report.verificationPassRate).toBeUndefined();
    expect(report.perTask).toHaveLength(3);
    expect(report.methodology).toContain('domain-event');
  });

  it('computes verification pass rate when runs exist', () => {
    const report = computeProjectMetrics(
      'proj_m',
      [
        stored('t1', 'verified', [
          makeEvent(
            't1',
            'verification.completed',
            '2026-01-01T00:00:00.000Z',
            {
              verificationStatus: 'verified',
            },
          ),
          makeEvent(
            't1',
            'verification.completed',
            '2026-01-01T00:01:00.000Z',
            {
              verificationStatus: 'failed',
            },
          ),
          makeEvent(
            't1',
            'verification.completed',
            '2026-01-01T00:02:00.000Z',
            {
              verificationStatus: 'verified',
            },
          ),
        ]),
      ],
      '2026-01-02T00:00:00.000Z',
    );
    expect(report.verificationRuns).toBe(3);
    expect(report.verificationPasses).toBe(2);
    expect(report.verificationPassRate).toBeCloseTo(0.667, 3);
    expect(report.verifiedTasks).toBe(1);
  });
});
