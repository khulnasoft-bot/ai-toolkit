import {
  createPostgresAgentRunMemo,
  createPostgresWorkflowEngine,
  type PostgresWorkflowEngine,
} from '@ai-toolkit/durable-workflow-engine';
import type { Pool } from 'pg';
import { createStepHandlerRegistry } from '@ai-toolkit/platform-workflow';
import {
  createPlanLevelExecutorHandler,
  type PlanLevelExecutorHandle,
} from './plan-level-handler';
import type { AgentRunMemo, DurableWorkflowEngine } from './worker';

export interface DurableWorkerStack {
  /** Feed into `createWorkflowWorker({ durableEngine, planLevelExecutor, agentRunMemo })`. */
  durableEngine: DurableWorkflowEngine & PostgresWorkflowEngine;
  planLevelExecutor: PlanLevelExecutorHandle;
  agentRunMemo: AgentRunMemo & { close(): Promise<void> };
  close(): Promise<void>;
}

/**
 * Composition root for durable plan execution (spec §5.4, delivery D4):
 * builds the Postgres workflow engine with the versioned
 * `plan_level_executor` handler registered, plus the agent-run memo store.
 * Inject the result into `createWorkflowWorker`; when `DATABASE_URL` is not
 * set the caller should omit these deps and the worker falls back to the
 * in-memory `WorkflowEngine`.
 */
export function createDurableWorkerStack(options: {
  connectionString?: string;
  pool?: Pool;
  workerId?: string;
}): DurableWorkerStack {
  const planLevelExecutor = createPlanLevelExecutorHandler();
  const registry = createStepHandlerRegistry();
  registry.register(planLevelExecutor.handler);

  const engine = createPostgresWorkflowEngine({
    connectionString: options.connectionString,
    pool: options.pool,
    workerId: options.workerId,
    registry,
  });
  const memo = createPostgresAgentRunMemo({
    connectionString: options.connectionString,
    pool: options.pool,
  });

  return {
    durableEngine: engine,
    planLevelExecutor,
    agentRunMemo: memo,
    async close() {
      await engine.close();
      await memo.close();
    },
  };
}
