import {
  topoSort,
  type PlanGraph,
  type PlanStep,
} from '@ai-toolkit/platform-agent-planner';
import type {
  StepHandler,
  StepHandlerContext,
  WorkflowManifest,
} from '@ai-toolkit/platform-workflow';

/** Groups plan steps into dependency-depth levels (topo order within each). */
export function groupPlanLevels(plan: PlanGraph): PlanStep[][] {
  const byId = new Map(plan.steps.map(s => [s.stepId, s]));
  const depth = new Map<string, number>();
  const depthOf = (id: string): number => {
    const cached = depth.get(id);
    if (cached !== undefined) return cached;
    const step = byId.get(id)!;
    const d = step.dependsOn.length
      ? 1 + Math.max(...step.dependsOn.map(depthOf))
      : 0;
    depth.set(id, d);
    return d;
  };
  for (const s of plan.steps) depthOf(s.stepId);
  const maxDepth = Math.max(...depth.values());
  const levels: PlanStep[][] = Array.from({ length: maxDepth + 1 }, () => []);
  for (const s of topoSort(plan)) levels[depth.get(s.stepId)!].push(s);
  return levels;
}

/**
 * Serializable manifest for plan execution on the durable engine
 * (architecture/specs/postgres-workflow-engine.md §5). One
 * `plan_level_executor@1` step per dependency level; the plan graph itself
 * flows as step input/output so no closures are persisted.
 */
export function buildTaskExecutionManifest(plan: PlanGraph): WorkflowManifest {
  const levels = groupPlanLevels(plan);
  return {
    workflowId: 'task_execution_v1',
    version: '1.0',
    steps: levels.map((_, i) => ({
      stepKey: `level_${i}`,
      handlerId: 'plan_level_executor',
      handlerVersion: 1,
      // One retry absorbs a single crashed attempt; agent_runs memoization
      // keeps the retry cheap (completed plan steps are replayed).
      retry: { maxAttempts: 2, backoffMs: 500 },
    })),
  };
}

export type PlanLevelExecutor = (
  levelIndex: number,
  levelSteps: PlanStep[],
  ctx: StepHandlerContext,
) => Promise<unknown>;

export interface PlanLevelExecutorHandle {
  handler: StepHandler<PlanGraph, PlanGraph>;
  /** Bind the per-run executor before driving the run. */
  setExecutor(runId: string, fn: PlanLevelExecutor): void;
  clearExecutor(runId: string): void;
}

/**
 * Versioned `plan_level_executor` step handler. The handler is stateless and
 * safe to register once; per-run work is bound via `setExecutor(runId)` so
 * the same handler version serves every task run.
 */
export function createPlanLevelExecutorHandler(): PlanLevelExecutorHandle {
  const executors = new Map<string, PlanLevelExecutor>();
  return {
    handler: {
      handlerId: 'plan_level_executor',
      version: 1,
      async run(input, ctx) {
        const match = /^level_(\d+)$/.exec(ctx.stepKey);
        if (!match) {
          throw new Error(
            `plan_level_executor: unexpected stepKey ${ctx.stepKey}`,
          );
        }
        const levelIndex = Number(match[1]);
        const execute = executors.get(ctx.runId);
        if (!execute) {
          throw new Error(
            `no plan executor registered for workflow run ${ctx.runId}`,
          );
        }
        const levelSteps = groupPlanLevels(input)[levelIndex];
        if (!levelSteps) {
          throw new Error(`plan level ${levelIndex} out of range`);
        }
        await execute(levelIndex, levelSteps, ctx);
        return input;
      },
    },
    setExecutor(runId, fn) {
      executors.set(runId, fn);
    },
    clearExecutor(runId) {
      executors.delete(runId);
    },
  };
}
