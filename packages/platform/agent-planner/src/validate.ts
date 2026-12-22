import type { PlanGraph, PlanStep } from './types';
import { PlanValidationError } from './types';
import { READ_ONLY_ROLES } from './role-contracts';

/** Validates a plan DAG: unique ids, known deps, acyclic, ≥1 step. Steps
 *  flagged `parallelSafe` must use a read-only role — anything else would
 *  allow concurrent shared-workspace edits (roadmap Phase 4 conflict
 *  control). */
export function validatePlan(plan: PlanGraph): void {
  if (!plan.steps.length) {
    throw new PlanValidationError('plan has no steps');
  }
  const ids = new Set<string>();
  for (const step of plan.steps) {
    if (ids.has(step.stepId)) {
      throw new PlanValidationError(`duplicate step id ${step.stepId}`);
    }
    ids.add(step.stepId);
    if (step.parallelSafe === true && !READ_ONLY_ROLES.has(step.role)) {
      throw new PlanValidationError(
        `step ${step.stepId} (${step.role}) is parallelSafe but not a read-only role`,
      );
    }
  }
  for (const step of plan.steps) {
    for (const dep of step.dependsOn) {
      if (!ids.has(dep)) {
        throw new PlanValidationError(
          `step ${step.stepId} depends on unknown step ${dep}`,
        );
      }
      if (dep === step.stepId) {
        throw new PlanValidationError(`step ${step.stepId} depends on itself`);
      }
    }
  }
  // Cycle detection via DFS.
  const state = new Map<string, 'visiting' | 'done'>();
  const byId = new Map(plan.steps.map(s => [s.stepId, s]));
  const visit = (id: string): void => {
    const s = state.get(id);
    if (s === 'done') return;
    if (s === 'visiting') {
      throw new PlanValidationError(`plan contains a cycle involving ${id}`);
    }
    state.set(id, 'visiting');
    for (const dep of byId.get(id)?.dependsOn ?? []) visit(dep);
    state.set(id, 'done');
  };
  for (const step of plan.steps) visit(step.stepId);
}

/** Returns step ids in topological order (deps first). */
export function topoSort(plan: PlanGraph): PlanStep[] {
  validatePlan(plan);
  const byId = new Map(plan.steps.map(s => [s.stepId, s]));
  const done = new Set<string>();
  const out: PlanStep[] = [];
  const visit = (id: string): void => {
    if (done.has(id)) return;
    for (const dep of byId.get(id)?.dependsOn ?? []) visit(dep);
    done.add(id);
    out.push(byId.get(id)!);
  };
  for (const step of plan.steps) visit(step.stepId);
  return out;
}
