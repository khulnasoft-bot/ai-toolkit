import {
  isTerminalTaskStatus,
  type EventEnvelope,
  type TaskStatus,
} from '@ai-toolkit/platform-contracts';
import type { StoredTask } from './task-store';

/**
 * Phase 7 productivity metrics — longitudinal measures computed from the
 * durable domain-event log. Methodology (stated per the roadmap criterion):
 *
 * - `durationMs`: wall-clock between the first and last recorded domain
 *   event for tasks in a terminal status. Includes queue/worker idle time —
 *   it measures task lead time, not pure agent compute.
 * - `repairCycles`: maximum `payload.repair.cycle` observed across the
 *   task's events (snapshots persisted on running/planning/needs_changes/
 *   failed transitions since the durable-counter fix).
 * - `verificationRuns`/`verificationPasses`: count of `verification.completed`
 *   events and those with `verificationStatus === 'verified'`.
 * - `published`: presence of a `draft_pr.created` event.
 * - `verified`: presence of `candidate.verified`, or a status at/past
 *   `verified` in the lifecycle.
 *
 * All measures derive from `task_events` — the same audit trail exposed via
 * `GET /v1/audit` — so metrics are reproducible and tenant-scoped.
 */
export const METRICS_METHODOLOGY =
  'Durations are first→last domain-event wall-clock for terminal tasks ' +
  '(includes queue/idle time). Repair cycles come from persisted ' +
  'repair.cycle snapshots; verification counts from verification.completed ' +
  'events; publication from draft_pr.created events.';

export interface TaskProductivityMetrics {
  taskId: string;
  status: TaskStatus;
  durationMs?: number;
  repairCycles: number;
  verificationRuns: number;
  verificationPasses: number;
  verified: boolean;
  published: boolean;
  stepsCompleted: number;
}

export interface ProjectProductivityReport {
  projectId: string;
  generatedAt: string;
  methodology: string;
  tasks: number;
  byStatus: Record<string, number>;
  terminalTasks: number;
  verifiedTasks: number;
  publishedTasks: number;
  failedTasks: number;
  /** Mean durationMs across terminal tasks that have one. */
  avgDurationMs?: number;
  maxDurationMs?: number;
  totalRepairCycles: number;
  maxRepairCycles: number;
  verificationRuns: number;
  verificationPasses: number;
  /** verificationPasses / verificationRuns; undefined when no runs. */
  verificationPassRate?: number;
  perTask: TaskProductivityMetrics[];
}

const VERIFIED_OR_LATER: readonly TaskStatus[] = [
  'verified',
  'awaiting_publication_authorization',
  'publishing',
  'completed',
  'completed_without_publish',
];

function eventTime(e: EventEnvelope): number {
  const t = Date.parse(e.occurredAt);
  return Number.isNaN(t) ? 0 : t;
}

function repairCycle(e: EventEnvelope): number {
  const repair = (e.payload as { repair?: { cycle?: unknown } } | undefined)
    ?.repair;
  return typeof repair?.cycle === 'number' ? repair.cycle : 0;
}

export function computeTaskMetrics(
  stored: StoredTask,
): TaskProductivityMetrics {
  const events = [...stored.events].sort((a, b) => eventTime(a) - eventTime(b));
  const terminal = isTerminalTaskStatus(stored.task.status);
  const first = events[0];
  const last = events[events.length - 1];
  const durationMs =
    terminal && first && last && last !== first
      ? Math.max(0, eventTime(last) - eventTime(first))
      : undefined;

  let repairCycles = 0;
  let verificationRuns = 0;
  let verificationPasses = 0;
  let verified = VERIFIED_OR_LATER.includes(stored.task.status);
  let published = false;
  let stepsCompleted = 0;

  for (const e of events) {
    repairCycles = Math.max(repairCycles, repairCycle(e));
    if (e.eventType === 'task.step.completed') stepsCompleted += 1;
    if (e.eventType === 'verification.completed') {
      verificationRuns += 1;
      const status = (e.payload as { verificationStatus?: unknown } | undefined)
        ?.verificationStatus;
      if (status === 'verified') verificationPasses += 1;
    }
    if (e.eventType === 'candidate.verified') verified = true;
    if (e.eventType === 'draft_pr.created') published = true;
  }

  return {
    taskId: stored.task.taskId,
    status: stored.task.status,
    durationMs,
    repairCycles,
    verificationRuns,
    verificationPasses,
    verified,
    published,
    stepsCompleted,
  };
}

export function computeProjectMetrics(
  projectId: string,
  tasks: StoredTask[],
  generatedAt: string,
): ProjectProductivityReport {
  const perTask = tasks.map(computeTaskMetrics);
  const byStatus: Record<string, number> = {};
  for (const t of tasks) {
    byStatus[t.task.status] = (byStatus[t.task.status] ?? 0) + 1;
  }

  const durations = perTask
    .map(t => t.durationMs)
    .filter((d): d is number => typeof d === 'number');
  const terminalTasks = perTask.filter(t =>
    isTerminalTaskStatus(t.status),
  ).length;
  const verificationRuns = perTask.reduce((n, t) => n + t.verificationRuns, 0);
  const verificationPasses = perTask.reduce(
    (n, t) => n + t.verificationPasses,
    0,
  );

  return {
    projectId,
    generatedAt,
    methodology: METRICS_METHODOLOGY,
    tasks: tasks.length,
    byStatus,
    terminalTasks,
    verifiedTasks: perTask.filter(t => t.verified).length,
    publishedTasks: perTask.filter(t => t.published).length,
    failedTasks: perTask.filter(t => t.status === 'failed').length,
    avgDurationMs: durations.length
      ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
      : undefined,
    maxDurationMs: durations.length ? Math.max(...durations) : undefined,
    totalRepairCycles: perTask.reduce((n, t) => n + t.repairCycles, 0),
    maxRepairCycles: perTask.reduce((n, t) => Math.max(n, t.repairCycles), 0),
    verificationRuns,
    verificationPasses,
    verificationPassRate:
      verificationRuns > 0
        ? Math.round((verificationPasses / verificationRuns) * 1000) / 1000
        : undefined,
    perTask,
  };
}
