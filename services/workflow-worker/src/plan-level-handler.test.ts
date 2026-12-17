import { describe, expect, it } from 'vitest';
import type { PlanGraph, PlanStep } from '@ai-toolkit/platform-agent-planner';
import {
  buildTaskExecutionManifest,
  createPlanLevelExecutorHandler,
  groupPlanLevels,
} from './plan-level-handler';

function step(stepId: string, dependsOn: string[] = []): PlanStep {
  return {
    stepId,
    kind: 'implement',
    role: 'implementer',
    title: stepId,
    instructions: `do ${stepId}`,
    allowedCapabilities: [],
    dependsOn,
  };
}

function plan(steps: PlanStep[]): PlanGraph {
  return {
    schemaVersion: '1.0',
    planId: 'plan_1',
    taskId: 'task_1',
    baseSha: 'abc',
    steps,
    createdAt: new Date().toISOString(),
  };
}

describe('groupPlanLevels', () => {
  it('groups steps by dependency depth in topo order', () => {
    const levels = groupPlanLevels(
      plan([
        step('a'),
        step('b', ['a']),
        step('c', ['a']),
        step('d', ['b', 'c']),
      ]),
    );
    expect(levels.map(l => l.map(s => s.stepId))).toEqual([
      ['a'],
      ['b', 'c'],
      ['d'],
    ]);
  });
});

describe('buildTaskExecutionManifest', () => {
  it('emits one pinned plan_level_executor step per level', () => {
    const m = buildTaskExecutionManifest(
      plan([step('a'), step('b', ['a']), step('c', ['a'])]),
    );
    expect(m.workflowId).toBe('task_execution_v1');
    expect(m.version).toBe('1.0');
    expect(m.steps).toHaveLength(2);
    expect(m.steps[0]).toMatchObject({
      stepKey: 'level_0',
      handlerId: 'plan_level_executor',
      handlerVersion: 1,
    });
    expect(m.steps[1].stepKey).toBe('level_1');
  });
});

describe('createPlanLevelExecutorHandler', () => {
  it('dispatches to the executor registered for the run', async () => {
    const { handler, setExecutor, clearExecutor } =
      createPlanLevelExecutorHandler();
    const p = plan([step('a'), step('b', ['a'])]);
    const seen: Array<{ level: number; steps: string[] }> = [];
    setExecutor('run_1', async (levelIndex, levelSteps) => {
      seen.push({ level: levelIndex, steps: levelSteps.map(s => s.stepId) });
    });
    const ctx = {
      runId: 'run_1',
      stepKey: 'level_1',
      signal: new AbortController().signal,
    };
    const out = await handler.run(p, ctx as never);
    expect(out).toBe(p);
    expect(seen).toEqual([{ level: 1, steps: ['b'] }]);
    clearExecutor('run_1');
  });

  it('fails when no executor is registered for the run', async () => {
    const { handler } = createPlanLevelExecutorHandler();
    await expect(
      handler.run(plan([step('a')]), {
        runId: 'run_x',
        stepKey: 'level_0',
        signal: new AbortController().signal,
      } as never),
    ).rejects.toThrow('no plan executor registered');
  });

  it('rejects unexpected step keys and out-of-range levels', async () => {
    const { handler, setExecutor } = createPlanLevelExecutorHandler();
    setExecutor('run_1', async () => undefined);
    const p = plan([step('a')]);
    const ctx = (stepKey: string) =>
      ({
        runId: 'run_1',
        stepKey,
        signal: new AbortController().signal,
      }) as never;
    await expect(handler.run(p, ctx('bogus'))).rejects.toThrow('stepKey');
    await expect(handler.run(p, ctx('level_9'))).rejects.toThrow(
      'out of range',
    );
  });
});
