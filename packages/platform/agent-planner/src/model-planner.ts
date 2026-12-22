import { createId } from '@ai-toolkit/platform-contracts';
import type { TaskSpec } from '@ai-toolkit/platform-contracts';
import type {
  ModelPort,
  ModelRequest,
  ModelResponse,
} from '@ai-toolkit/platform-model-adapters';
import type {
  AgentRole,
  PlanContext,
  PlanGraph,
  PlanReviewer,
  PlanReviewVerdict,
  PlanStep,
  PlanStepKind,
  TaskPlanner,
} from './types';
import { validatePlan } from './validate';
import { READ_ONLY_ROLES } from './role-contracts';

const STEP_KINDS: readonly PlanStepKind[] = [
  'inspect',
  'implement',
  'test',
  'verify',
  'review',
  'report',
];

const AGENT_ROLES: readonly AgentRole[] = [
  'repository-analyst',
  'architect-planner',
  'implementer',
  'test-engineer',
  'security-reviewer',
  'independent-reviewer',
  'documentation-agent',
  'orchestrator',
];

/** Capability universe model-generated steps may request (fail-safe: the
 *  planner intersects requests with this set, never expanding privileges). */
export const DEFAULT_PLAN_CAPABILITIES: readonly string[] = [
  'filesystem.read_file',
  'filesystem.list_dir',
  'repo.search',
  'filesystem.write_file',
  'filesystem.apply_patch',
  'shell.run_command',
];

export class ModelPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelPlanError';
  }
}

/** A generated plan was rejected by the configured reviewer. */
export class PlanReviewError extends Error {
  constructor(
    message: string,
    readonly findings: string[],
  ) {
    super(message);
    this.name = 'PlanReviewError';
  }
}

export interface ModelPlannerOptions {
  model: ModelPort;
  /** Capability ids steps may request; defaults to DEFAULT_PLAN_CAPABILITIES. */
  allowedCapabilities?: readonly string[];
  /** Optional review pass run on the generated plan before returning. */
  reviewer?: PlanReviewer;
  /**
   * Fallback planner used when the model output cannot be parsed, fails
   * validation, is rejected by the reviewer, or the model call errors.
   * Without a fallback the error propagates (fail closed).
   */
  fallback?: TaskPlanner;
  /** Hard cap on plan steps (default 12). */
  maxSteps?: number;
  maxTokens?: number;
  temperature?: number;
  now?: () => Date;
}

const PLAN_SYSTEM_PROMPT = `You are a planning engine for an autonomous coding agent platform.
Given a task spec, produce a JSON plan describing the steps an agent team should execute.

Output ONLY a JSON object of the form:
{
  "steps": [
    {
      "stepId": "step_<short_unique_name>",
      "kind": "inspect|implement|test|verify|review|report",
      "role": "repository-analyst|architect-planner|implementer|test-engineer|security-reviewer|independent-reviewer|documentation-agent|orchestrator",
      "title": "short title",
      "instructions": "detailed instructions for the agent",
      "allowedCapabilities": ["capability.id"],
      "dependsOn": ["step_id"],
      "parallelSafe": true,
      "modelRef": "optional pinned model reference",
      "budget": {"maxModelCalls": 5, "maxToolCalls": 10}
    }
  ]
}

Rules:
- Every dependsOn entry must reference another step's stepId; no cycles.
- Use "inspect"/"review" steps with read-only roles for analysis; "implement" for edits; "test" for verification work; "report" last.
- Include at least one review step before the final report when the change is non-trivial.
- allowedCapabilities must only use ids from the provided capability list.
- parallelSafe=true only for steps that do not modify the workspace.`;

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start === -1 || end <= start) {
      throw new ModelPlanError('model output is not valid JSON');
    }
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      throw new ModelPlanError('model output is not valid JSON');
    }
  }
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string');
}

function normalizeStep(
  raw: unknown,
  index: number,
  allowed: ReadonlySet<string>,
): PlanStep {
  if (typeof raw !== 'object' || raw === null) {
    throw new ModelPlanError(`step at index ${index} is not an object`);
  }
  const s = raw as Record<string, unknown>;
  const kind = s.kind;
  if (typeof kind !== 'string' || !STEP_KINDS.includes(kind as PlanStepKind)) {
    throw new ModelPlanError(
      `step ${String(s.stepId ?? index)} has invalid kind ${JSON.stringify(kind)}`,
    );
  }
  const role = s.role;
  if (typeof role !== 'string' || !AGENT_ROLES.includes(role as AgentRole)) {
    throw new ModelPlanError(
      `step ${String(s.stepId ?? index)} has invalid role ${JSON.stringify(role)}`,
    );
  }
  const stepId =
    typeof s.stepId === 'string' && s.stepId.trim()
      ? s.stepId.trim()
      : `step_${index + 1}`;
  return {
    stepId,
    kind: kind as PlanStepKind,
    role: role as AgentRole,
    title: typeof s.title === 'string' ? s.title : '',
    instructions: typeof s.instructions === 'string' ? s.instructions : '',
    // Intersect with the capability universe — model output can never
    // expand the privileges a step is granted.
    allowedCapabilities: asStringArray(s.allowedCapabilities).filter(c =>
      allowed.has(c),
    ),
    dependsOn: asStringArray(s.dependsOn),
    // Conflict control: only read-only roles may ever be parallelSafe —
    // model output cannot widen concurrency for workspace-writing steps.
    parallelSafe:
      READ_ONLY_ROLES.has(role as AgentRole) && s.parallelSafe !== false,
    modelRef: asString(s.modelRef),
    budget: normalizeBudget(s.budget),
  };
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

const BUDGET_NUMBER_KEYS = [
  'maxModelCalls',
  'maxTokens',
  'maxCostMicros',
  'maxToolCalls',
] as const;

/** Keeps only well-formed numeric budget overrides from model output. */
function normalizeBudget(raw: unknown): PlanStep['budget'] | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const budget: NonNullable<PlanStep['budget']> = {};
  for (const key of BUDGET_NUMBER_KEYS) {
    const v = r[key];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      budget[key] = v;
    }
  }
  const deadlineAt = asString(r.deadlineAt);
  if (deadlineAt && !Number.isNaN(Date.parse(deadlineAt))) {
    budget.deadlineAt = deadlineAt;
  }
  return Object.keys(budget).length ? budget : undefined;
}

export function normalizeModelPlan(
  task: TaskSpec,
  raw: unknown,
  options: { allowedCapabilities?: readonly string[]; maxSteps?: number } = {},
  now: () => Date = () => new Date(),
): PlanGraph {
  const allowed = new Set(
    options.allowedCapabilities ?? DEFAULT_PLAN_CAPABILITIES,
  );
  const maxSteps = options.maxSteps ?? 12;

  const stepsRaw = (raw as { steps?: unknown }).steps;
  if (!Array.isArray(stepsRaw) || stepsRaw.length === 0) {
    throw new ModelPlanError('model plan has no steps');
  }
  if (stepsRaw.length > maxSteps) {
    throw new ModelPlanError(
      `model plan has ${stepsRaw.length} steps (max ${maxSteps})`,
    );
  }
  const steps = stepsRaw.map((s, i) => normalizeStep(s, i, allowed));

  const plan: PlanGraph = {
    schemaVersion: '1.0',
    planId: createId('plan'),
    taskId: task.taskId,
    baseSha: task.repository.baseSha,
    steps,
    createdAt: now().toISOString(),
  };
  // Structural validation: unique ids, known deps, acyclic.
  validatePlan(plan);
  return plan;
}

function planRequest(
  task: TaskSpec,
  modelRef: string,
  options: ModelPlannerOptions,
  context?: PlanContext,
): ModelRequest {
  const capabilityList = (
    options.allowedCapabilities ?? DEFAULT_PLAN_CAPABILITIES
  ).join(', ');
  return {
    modelRef,
    maxTokens: options.maxTokens ?? 2048,
    temperature: options.temperature ?? 0.2,
    messages: [
      { role: 'system', content: PLAN_SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          `Task objective: ${task.objective}`,
          `Acceptance criteria:\n${task.acceptanceCriteria
            .map(c => `- ${c.description}`)
            .join('\n')}`,
          task.constraints
            ? `Constraints: ${JSON.stringify(task.constraints)}`
            : undefined,
          context?.repairCycle
            ? `Repair cycle ${context.repairCycle}: the previous candidate failed verification or review. Address the evidence below in the new plan.`
            : undefined,
          context?.failedChecks?.length
            ? `Failed verification checks:\n${context.failedChecks.map(c => `- ${c}`).join('\n')}`
            : undefined,
          context?.reviewFindings?.length
            ? `Reviewer findings on the previous candidate:\n${context.reviewFindings.map(f => `- ${f}`).join('\n')}`
            : undefined,
          `Allowed capability ids: ${capabilityList}`,
          `Repository base SHA: ${task.repository.baseSha}`,
        ]
          .filter(Boolean)
          .join('\n\n'),
      },
    ],
  };
}

/**
 * Model-driven planner (P5): asks a `ModelPort` for a plan DAG, normalizes
 * and validates it, optionally runs a reviewer pass, and falls back to a
 * heuristic planner when configured. The returned plan is always a valid
 * `PlanGraph` — model output is untrusted and never executed unvalidated.
 */
export function createModelPlanner(options: ModelPlannerOptions): TaskPlanner {
  const now = options.now ?? (() => new Date());

  async function generate(
    task: TaskSpec,
    context?: PlanContext,
  ): Promise<PlanGraph> {
    const response: ModelResponse = await options.model.generate(
      planRequest(task, options.model.modelRef, options, context),
      new AbortController().signal,
    );
    if (
      response.finishReason === 'cancelled' ||
      response.finishReason === 'error'
    ) {
      throw new ModelPlanError(
        `model returned finishReason=${response.finishReason}`,
      );
    }
    if (!response.text?.trim()) {
      throw new ModelPlanError('model returned no plan text');
    }
    const raw = extractJson(response.text);
    const plan = normalizeModelPlan(
      task,
      raw,
      {
        allowedCapabilities: options.allowedCapabilities,
        maxSteps: options.maxSteps,
      },
      now,
    );
    if (options.reviewer) {
      const verdict = await options.reviewer.review(plan, task);
      if (!verdict.approved) {
        throw new PlanReviewError(
          `plan rejected by reviewer: ${verdict.findings.join('; ') || 'no findings given'}`,
          verdict.findings,
        );
      }
    }
    return plan;
  }

  return {
    async plan(task, context) {
      try {
        return await generate(task, context);
      } catch (err) {
        if (options.fallback) {
          return options.fallback.plan(task, context);
        }
        throw err;
      }
    },
  };
}

const REVIEW_SYSTEM_PROMPT = `You are a plan reviewer for an autonomous coding agent.
Given a task and a proposed execution plan (JSON), decide whether the plan is
safe and likely to satisfy the acceptance criteria.

Output ONLY JSON: {"approved": boolean, "findings": ["..."]}
Reject plans that: modify files outside the objective's scope, skip verification,
contain circular or impossible dependencies, request excessive capabilities, or
ignore acceptance criteria.`;

/**
 * Model-driven plan reviewer: asks the model to approve/reject a generated
 * `PlanGraph`. Malformed reviewer output fails closed (not approved).
 */
export function createModelPlanReviewer(options: {
  model: ModelPort;
  maxTokens?: number;
}): PlanReviewer {
  return {
    async review(plan, task): Promise<PlanReviewVerdict> {
      const response = await options.model.generate(
        {
          modelRef: options.model.modelRef,
          maxTokens: options.maxTokens ?? 1024,
          temperature: 0,
          messages: [
            { role: 'system', content: REVIEW_SYSTEM_PROMPT },
            {
              role: 'user',
              content: [
                `Task objective: ${task.objective}`,
                `Acceptance criteria:\n${task.acceptanceCriteria
                  .map(c => `- ${c.description}`)
                  .join('\n')}`,
                `Plan:\n${JSON.stringify(plan.steps, null, 2)}`,
              ].join('\n\n'),
            },
          ],
        },
        new AbortController().signal,
      );
      if (!response.text?.trim()) {
        return { approved: false, findings: ['reviewer returned no output'] };
      }
      try {
        const parsed = extractJson(response.text) as {
          approved?: unknown;
          findings?: unknown;
        };
        return {
          approved: parsed.approved === true,
          findings: asStringArray(parsed.findings),
        };
      } catch {
        return {
          approved: false,
          findings: ['reviewer output was not valid JSON'],
        };
      }
    },
  };
}
