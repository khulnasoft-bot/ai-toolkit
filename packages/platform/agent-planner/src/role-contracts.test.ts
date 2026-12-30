import { describe, expect, it } from 'vitest';
import type { TaskSpec } from '@ai-toolkit/platform-contracts';
import { parseReviewDisposition, buildStepInput } from './role-contracts';
import { validatePlan } from './validate';
import { PlanValidationError, type PlanGraph, type PlanStep } from './types';
import { normalizeModelPlan } from './model-planner';
import { createHeuristicPlanner } from './planner';

const task = {
  taskId: 'task_1',
  objective: 'obj',
  acceptanceCriteria: [],
  repository: { baseSha: 'a'.repeat(40) },
} as unknown as TaskSpec;

describe('parseReviewDisposition', () => {
  it('parses a bare JSON disposition', () => {
    const d = parseReviewDisposition(
      '{"verdict":"approve","summary":"looks good","findings":[{"severity":"low","message":"nit","path":"src/x.ts"}]}',
    );
    expect(d).toEqual({
      verdict: 'approve',
      summary: 'looks good',
      findings: [{ severity: 'low', message: 'nit', path: 'src/x.ts' }],
    });
  });

  it('extracts JSON surrounded by prose', () => {
    const d = parseReviewDisposition(
      'Here is my review. {"verdict":"request_changes","summary":"fix it","findings":[]} trailing',
    );
    expect(d?.verdict).toBe('request_changes');
  });

  it('returns undefined for missing/invalid verdicts', () => {
    expect(parseReviewDisposition('no json here')).toBeUndefined();
    expect(parseReviewDisposition('{"verdict":"lgtm"}')).toBeUndefined();
    expect(parseReviewDisposition('{"summary":"no verdict"}')).toBeUndefined();
    expect(parseReviewDisposition('')).toBeUndefined();
  });

  it('defaults unknown finding severity to info and drops malformed findings', () => {
    const d = parseReviewDisposition(
      '{"verdict":"comment","findings":[{"severity":"bogus","message":"m"},{"message":""},"junk"]}',
    );
    expect(d?.findings).toEqual([
      { severity: 'info', message: 'm', path: undefined },
    ]);
  });
});

describe('validatePlan parallelSafe conflict control', () => {
  const base: PlanGraph = {
    schemaVersion: '1.0',
    planId: 'plan_1',
    taskId: 'task_1',
    baseSha: 'a'.repeat(40),
    createdAt: new Date().toISOString(),
    steps: [
      {
        stepId: 's1',
        kind: 'implement',
        role: 'implementer',
        title: '',
        instructions: '',
        allowedCapabilities: [],
        dependsOn: [],
        parallelSafe: true,
      },
    ],
  };

  it('rejects parallelSafe on a writer role', () => {
    expect(() => validatePlan(base)).toThrow(PlanValidationError);
  });

  it('accepts parallelSafe on a read-only role', () => {
    const ok: PlanGraph = {
      ...base,
      steps: [
        { ...base.steps[0]!, role: 'independent-reviewer', kind: 'review' },
      ],
    };
    expect(() => validatePlan(ok)).not.toThrow();
  });
});

describe('normalizeModelPlan parallelSafe clamp', () => {
  it('forces parallelSafe=false for writer roles even when the model asks', () => {
    const plan = normalizeModelPlan(task, {
      steps: [
        {
          stepId: 'w1',
          kind: 'implement',
          role: 'implementer',
          instructions: 'x',
          dependsOn: [],
          parallelSafe: true,
        },
      ],
    });
    expect(plan.steps[0]!.parallelSafe).toBe(false);
  });

  it('defaults read-only roles to parallelSafe and honors explicit false', () => {
    const plan = normalizeModelPlan(task, {
      steps: [
        {
          stepId: 'r1',
          kind: 'review',
          role: 'security-reviewer',
          instructions: 'x',
        },
        {
          stepId: 'r2',
          kind: 'review',
          role: 'independent-reviewer',
          instructions: 'x',
          dependsOn: ['r1'],
          parallelSafe: false,
        },
      ],
    });
    expect(plan.steps[0]!.parallelSafe).toBe(true);
    expect(plan.steps[1]!.parallelSafe).toBe(false);
  });
});

describe('heuristic planner repair context', () => {
  it('feeds failed checks and review findings into the implement step', () => {
    const planner = createHeuristicPlanner();
    const plan = planner.plan(task, {
      repairCycle: 1,
      failedChecks: ['unit-tests:failed'],
      reviewFindings: ['independent-reviewer high finding: missing null check'],
    });
    const implement = plan.steps.find(s => s.stepId === 'step_implement')!;
    expect(implement.instructions).toContain('unit-tests:failed');
    expect(implement.instructions).toContain('missing null check');
  });

  it('omits repair notes on the initial plan', () => {
    const planner = createHeuristicPlanner();
    const plan = planner.plan(task);
    const implement = plan.steps.find(s => s.stepId === 'step_implement')!;
    expect(implement.instructions).not.toContain('failed on the previous');
  });
});

describe('buildStepInput', () => {
  it('carries typed upstream outcomes with truncated outputs', () => {
    const step: PlanStep = {
      stepId: 's2',
      kind: 'review',
      role: 'independent-reviewer',
      title: '',
      instructions: 'review it',
      allowedCapabilities: [],
      dependsOn: ['s1'],
    };
    const input = buildStepInput(
      { taskId: 'task_1' },
      step,
      [
        {
          stepId: 's1',
          kind: 'implement',
          role: 'implementer',
          status: 'completed',
          output: 'x'.repeat(5000),
        },
      ],
      { leaseId: 'lease_1', fencingToken: 3 },
    );
    expect(input.objective).toBe('review it');
    expect(input.upstream).toHaveLength(1);
    expect(input.upstream[0]!.output).toContain('[truncated]');
    expect(input.lease).toEqual({ leaseId: 'lease_1', fencingToken: 3 });
  });
});
