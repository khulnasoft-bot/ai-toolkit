import { describe, expect, it } from 'vitest';
import { createDurableWorkerStack } from './composition';

describe('createDurableWorkerStack', () => {
  it('wires the durable engine, plan_level_executor handler, and memo store', async () => {
    // No connections are opened until a query runs, so this is safe without
    // DATABASE_URL.
    const stack = createDurableWorkerStack({
      connectionString: 'postgres://localhost:1/unused',
    });
    expect(stack.durableEngine).toBeDefined();
    expect(stack.planLevelExecutor.handler).toMatchObject({
      handlerId: 'plan_level_executor',
      version: 1,
    });
    expect(stack.agentRunMemo).toBeDefined();
    await stack.close();
  });
});
