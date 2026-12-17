import { describe, expect, it } from 'vitest';
import {
  createStepHandlerRegistry,
  HandlerVersionMissingError,
  validateWorkflowManifest,
  type StepHandler,
} from './manifest';

const echo: StepHandler<string, string> = {
  handlerId: 'echo',
  version: 1,
  run: async input => `echo:${input}`,
};

describe('step handler registry', () => {
  it('registers and resolves handlers by id and version', async () => {
    const registry = createStepHandlerRegistry();
    registry.register(echo);
    registry.register({ ...echo, version: 2, run: async i => `v2:${i}` });
    expect(await registry.get('echo', 1).run('a', {} as never)).toBe('echo:a');
    expect(await registry.get('echo', 2).run('a', {} as never)).toBe('v2:a');
    expect(registry.has('echo', 1)).toBe(true);
    expect(registry.has('echo', 3)).toBe(false);
  });

  it('fails closed on missing handler versions', () => {
    const registry = createStepHandlerRegistry();
    registry.register(echo);
    expect(() => registry.get('echo', 99)).toThrow(HandlerVersionMissingError);
    expect(() => registry.get('nope', 1)).toThrow(HandlerVersionMissingError);
  });

  it('rejects duplicate handler registrations', () => {
    const registry = createStepHandlerRegistry();
    registry.register(echo);
    expect(() => registry.register(echo)).toThrow(/already registered/);
  });
});

describe('validateWorkflowManifest', () => {
  const base = {
    workflowId: 'wf',
    version: '1.0',
    steps: [
      { stepKey: 's1', handlerId: 'echo', handlerVersion: 1 },
      { stepKey: 's2', handlerId: 'echo', handlerVersion: 2 },
    ],
  };

  it('accepts a valid manifest', () => {
    expect(() => validateWorkflowManifest(base)).not.toThrow();
  });

  it('rejects empty steps and duplicate stepKeys', () => {
    expect(() => validateWorkflowManifest({ ...base, steps: [] })).toThrow(
      /must not be empty/,
    );
    expect(() =>
      validateWorkflowManifest({
        ...base,
        steps: [base.steps[0], base.steps[0]],
      }),
    ).toThrow(/duplicate stepKey/);
  });

  it('rejects missing handler refs and bad versions', () => {
    expect(() =>
      validateWorkflowManifest({
        ...base,
        steps: [{ stepKey: 's', handlerId: '', handlerVersion: 1 }],
      }),
    ).toThrow(/handlerId required/);
    expect(() =>
      validateWorkflowManifest({
        ...base,
        steps: [{ stepKey: 's', handlerId: 'h', handlerVersion: 0 }],
      }),
    ).toThrow(/handlerVersion/);
  });
});
