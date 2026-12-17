import { describe, expect, it } from 'vitest';
import type { TaskSpec } from '@ai-toolkit/platform-contracts';
import { createFakeModelPort } from '@ai-toolkit/platform-model-adapters';
import {
  createHeuristicPlanner,
  createModelPlanReviewer,
  createModelPlanner,
  ModelPlanError,
  normalizeModelPlan,
  PlanReviewError,
  validatePlan,
} from './index';

const task: TaskSpec = {
  schemaVersion: '1.0',
  taskId: 'task_mp1',
  projectId: 'proj_1',
  status: 'planning',
  version: 1,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  repository: {
    repositoryId: 'repo_1',
    provider: 'github',
    owner: 'acme',
    name: 'service',
    baseSha: 'a'.repeat(40),
  },
  objective: 'Add correlation IDs',
  acceptanceCriteria: [
    { id: 'AC-1', description: 'IDs propagate', verification: 'unit_test' },
  ],
};

const validPlanJson = JSON.stringify({
  steps: [
    {
      stepId: 'step_analyze',
      kind: 'inspect',
      role: 'repository-analyst',
      title: 'Analyze',
      instructions: 'Find where IDs are generated',
      allowedCapabilities: ['filesystem.read_file', 'repo.search'],
      dependsOn: [],
    },
    {
      stepId: 'step_impl',
      kind: 'implement',
      role: 'implementer',
      title: 'Implement',
      instructions: 'Add correlation ID propagation',
      allowedCapabilities: [
        'filesystem.read_file',
        'filesystem.write_file',
        'shell.run_command',
        'admin.delete_everything',
      ],
      dependsOn: ['step_analyze'],
    },
    {
      stepId: 'step_test',
      kind: 'test',
      role: 'test-engineer',
      title: 'Test',
      instructions: 'Add unit tests',
      allowedCapabilities: ['shell.run_command'],
      dependsOn: ['step_impl'],
    },
    {
      stepId: 'step_review',
      kind: 'review',
      role: 'security-reviewer',
      title: 'Review',
      instructions: 'Security review',
      allowedCapabilities: ['filesystem.read_file'],
      dependsOn: ['step_test'],
      parallelSafe: true,
    },
    {
      stepId: 'step_report',
      kind: 'report',
      role: 'orchestrator',
      title: 'Report',
      instructions: 'Summarize',
      allowedCapabilities: [],
      dependsOn: ['step_review'],
    },
  ],
});

describe('normalizeModelPlan', () => {
  it('normalizes a valid model plan and strips out-of-universe capabilities', () => {
    const plan = normalizeModelPlan(task, JSON.parse(validPlanJson));
    expect(plan.taskId).toBe('task_mp1');
    expect(plan.baseSha).toBe('a'.repeat(40));
    expect(plan.steps).toHaveLength(5);
    const impl = plan.steps.find(s => s.stepId === 'step_impl')!;
    // 'admin.delete_everything' is outside the capability universe → dropped.
    expect(impl.allowedCapabilities).not.toContain('admin.delete_everything');
    expect(impl.allowedCapabilities).toContain('filesystem.write_file');
    // parallelSafe defaults to true only for read-only roles.
    expect(
      plan.steps.find(s => s.stepId === 'step_analyze')!.parallelSafe,
    ).toBe(true);
    expect(impl.parallelSafe).toBe(false);
    expect(() => validatePlan(plan)).not.toThrow();
  });

  it('rejects invalid kinds, roles, empty plans and oversized plans', () => {
    expect(() =>
      normalizeModelPlan(task, {
        steps: [{ kind: 'hack', role: 'implementer' }],
      }),
    ).toThrow(ModelPlanError);
    expect(() =>
      normalizeModelPlan(task, {
        steps: [{ kind: 'implement', role: 'superuser' }],
      }),
    ).toThrow(ModelPlanError);
    expect(() => normalizeModelPlan(task, { steps: [] })).toThrow(
      ModelPlanError,
    );
    expect(() =>
      normalizeModelPlan(
        task,
        {
          steps: Array.from({ length: 13 }, (_, i) => ({
            kind: 'inspect',
            role: 'repository-analyst',
            stepId: `s${i}`,
          })),
        },
        { maxSteps: 12 },
      ),
    ).toThrow(ModelPlanError);
  });

  it('rejects cyclic and dangling-dependency plans via validatePlan', () => {
    expect(() =>
      normalizeModelPlan(task, {
        steps: [
          {
            kind: 'inspect',
            role: 'repository-analyst',
            stepId: 'a',
            dependsOn: ['b'],
          },
          {
            kind: 'inspect',
            role: 'repository-analyst',
            stepId: 'b',
            dependsOn: ['a'],
          },
        ],
      }),
    ).toThrow();
    expect(() =>
      normalizeModelPlan(task, {
        steps: [
          {
            kind: 'inspect',
            role: 'repository-analyst',
            stepId: 'a',
            dependsOn: ['missing'],
          },
        ],
      }),
    ).toThrow();
  });
});

describe('createModelPlanner', () => {
  it('generates a validated plan from model JSON', async () => {
    const model = createFakeModelPort({
      defaultResponse: { text: validPlanJson, finishReason: 'stop' },
    });
    const planner = createModelPlanner({ model });
    const plan = await planner.plan(task);
    expect(plan.steps).toHaveLength(5);
    expect(model.calls).toHaveLength(1);
    expect(model.calls[0]!.messages[0]!.role).toBe('system');
    expect(model.calls[0]!.messages[1]!.content).toContain(task.objective);
  });

  it('parses JSON embedded in prose', async () => {
    const model = createFakeModelPort({
      defaultResponse: {
        text: `Here is the plan:\n${validPlanJson}\nDone.`,
        finishReason: 'stop',
      },
    });
    const planner = createModelPlanner({ model });
    const plan = await planner.plan(task);
    expect(plan.steps.length).toBeGreaterThan(0);
  });

  it('falls back to the heuristic planner on unparseable output', async () => {
    const model = createFakeModelPort({
      defaultResponse: { text: 'not json at all', finishReason: 'stop' },
    });
    const planner = createModelPlanner({
      model,
      fallback: createHeuristicPlanner(),
    });
    const plan = await planner.plan(task);
    expect(plan.steps.some(s => s.role === 'implementer')).toBe(true);
  });

  it('throws ModelPlanError without a fallback', async () => {
    const model = createFakeModelPort({
      defaultResponse: { text: 'garbage', finishReason: 'stop' },
    });
    const planner = createModelPlanner({ model });
    await expect(planner.plan(task)).rejects.toBeInstanceOf(ModelPlanError);
  });

  it('runs the reviewer and rejects disallowed plans', async () => {
    const plannerModel = createFakeModelPort({
      defaultResponse: { text: validPlanJson, finishReason: 'stop' },
    });
    const reviewer = createModelPlanReviewer({
      model: createFakeModelPort({
        defaultResponse: {
          text: '{"approved": false, "findings": ["skips verification"]}',
          finishReason: 'stop',
        },
      }),
    });
    const planner = createModelPlanner({
      model: plannerModel,
      reviewer,
      fallback: createHeuristicPlanner(),
    });
    // Reviewer rejects → falls back to heuristic plan.
    const plan = await planner.plan(task);
    expect(plan.steps.some(s => s.role === 'security-reviewer')).toBe(true);

    // Without fallback the rejection propagates.
    const strict = createModelPlanner({ model: plannerModel, reviewer });
    await expect(strict.plan(task)).rejects.toBeInstanceOf(PlanReviewError);
  });
});

describe('createModelPlanReviewer', () => {
  it('approves valid reviewer JSON and fails closed on garbage', async () => {
    const approveModel = createFakeModelPort({
      defaultResponse: {
        text: '{"approved": true, "findings": []}',
        finishReason: 'stop',
      },
    });
    const reviewer = createModelPlanReviewer({ model: approveModel });
    const plan = normalizeModelPlan(task, JSON.parse(validPlanJson));
    const verdict = await reviewer.review(plan, task);
    expect(verdict.approved).toBe(true);

    const garbage = createModelPlanReviewer({
      model: createFakeModelPort({
        defaultResponse: { text: '<<not json>>', finishReason: 'stop' },
      }),
    });
    const bad = await garbage.review(plan, task);
    expect(bad.approved).toBe(false);
  });
});
