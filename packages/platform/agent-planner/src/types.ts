import type { AgentAssignment, TaskSpec } from '@ai-toolkit/platform-contracts';

export const PLAN_SCHEMA_VERSION = '1.0' as const;

export type PlanStepKind =
  | 'inspect'
  | 'implement'
  | 'test'
  | 'verify'
  | 'review'
  | 'report';

/** Agent roles from blueprint `03` §4 — one shared runtime, role config. */
export type AgentRole =
  | 'repository-analyst'
  | 'architect-planner'
  | 'implementer'
  | 'test-engineer'
  | 'security-reviewer'
  | 'independent-reviewer'
  | 'documentation-agent'
  | 'orchestrator';

export interface PlanStep {
  /** Stable step id within the plan, e.g. 'step_1'. */
  stepId: string;
  kind: PlanStepKind;
  /** Agent role executing this step (blueprint `03` §4). */
  role: AgentRole;
  title: string;
  /** Free-text instructions handed to the agent as its input objective. */
  instructions: string;
  /** Capability ids the step's agent may invoke. */
  allowedCapabilities: string[];
  /** Step ids that must complete before this step can start. */
  dependsOn: string[];
  /**
   * When false, this step must not run concurrently with siblings at the
   * same dependency depth (default true only for read-only roles).
   */
  parallelSafe?: boolean;
  /**
   * Optional pinned model reference for this step's agent run. When set it
   * bypasses role-based routing; the worker fails if no ModelPort is
   * registered for it.
   */
  modelRef?: string;
  /** Optional per-step budget overrides (merged over worker defaults;
   *  task-level cost/deadline caps still apply). */
  budget?: Partial<AgentAssignment<unknown>['budget']>;
}

export interface PlanGraph {
  schemaVersion: string;
  planId: string;
  taskId: string;
  /** Base commit the plan was produced against. */
  baseSha: string;
  steps: PlanStep[];
  createdAt: string;
}

export class PlanValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlanValidationError';
  }
}

/**
 * Optional context for repair-cycle replans (roadmap Phase 4 bounded
 * repair loops): evidence from the previous candidate — reviewer findings
 * and verification checks that did not pass — so the next plan can address
 * them explicitly instead of starting blind.
 */
export interface PlanContext {
  /** Repair cycle index; 0/undefined = initial plan. */
  repairCycle?: number;
  /** Reviewer findings from the previous candidate (bounded list). */
  reviewFindings?: string[];
  /** `id:status` of verification checks that did not pass. */
  failedChecks?: string[];
}

/**
 * Planner port: produces a plan for a task. May be synchronous (heuristic)
 * or asynchronous (model-driven). The result is always validated before
 * persistence by callers. `context` carries repair-cycle evidence on
 * re-plans; initial plans receive `undefined`.
 */
export interface TaskPlanner {
  plan(task: TaskSpec, context?: PlanContext): PlanGraph | Promise<PlanGraph>;
}

/** Verdict from a plan reviewer pass (model-driven or heuristic). */
export interface PlanReviewVerdict {
  approved: boolean;
  findings: string[];
}

/** Reviews a generated plan before it is persisted/executed. */
export interface PlanReviewer {
  review(plan: PlanGraph, task: TaskSpec): Promise<PlanReviewVerdict>;
}
