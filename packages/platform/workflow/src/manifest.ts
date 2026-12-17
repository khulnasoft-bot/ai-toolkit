/**
 * Serializable workflow manifests and versioned step handlers for the
 * Postgres-backed durable engine
 * (architecture/specs/postgres-workflow-engine.md). Manifests contain only
 * references — never closures — so run rows are fully serializable and
 * resumable across process restarts and deploys.
 */

/** Serializable step reference stored in a manifest and run row. */
export interface WorkflowStepDescriptor {
  /** Stable identity within the manifest; unique per run. */
  stepKey: string;
  /** Registry lookup key for the executor. */
  handlerId: string;
  /** Handler version pinned for this manifest version. */
  handlerVersion: number;
  /** Per-step retry policy; engine defaults apply when absent. */
  retry?: StepRetryPolicy;
  /** Per-step timeout; run-level default applies when absent. */
  timeoutMs?: number;
  /** Human-readable label for observability. */
  label?: string;
}

/** Immutable, versioned workflow definition. */
export interface WorkflowManifest {
  workflowId: string;
  /** Immutable version tag, e.g. 'task_execution_v1.0'. */
  version: string;
  steps: WorkflowStepDescriptor[];
}

export interface StepRetryPolicy {
  /** Total attempts including the first. Default 1 (no retry). */
  maxAttempts?: number;
  /** Delay before attempt n+1; may be a function of attempt number. */
  backoffMs?: number | ((attempt: number) => number);
  /** Classify an error as retryable; default: all errors retryable. */
  retryable?: (error: unknown) => boolean;
}

/** Error marker for errors a step retry policy should retry. */
export class RetryableStepError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'RetryableStepError';
    if (options?.cause !== undefined) {
      (this as { cause?: unknown }).cause = options.cause;
    }
  }
}

/** Registered, versioned step implementation. */
export interface StepHandler<I = unknown, O = unknown> {
  handlerId: string;
  version: number;
  run(input: I, ctx: StepHandlerContext): Promise<O>;
}

export interface StepHandlerContext {
  runId: string;
  /** task_steps.id surrogate key. */
  stepId: string;
  stepKey: string;
  /** 1-based attempt number. */
  attempt: number;
  /** Aborted on run cancellation or executor shutdown. */
  signal: AbortSignal;
  /** Cooperative deadline (epoch ms); handlers should honor it. */
  deadlineAt?: number;
}

export class HandlerVersionMissingError extends Error {
  constructor(handlerId: string, version: number) {
    super(`no handler ${handlerId}@${version} registered`);
    this.name = 'HandlerVersionMissingError';
  }
}

export interface StepHandlerRegistry {
  register<I, O>(handler: StepHandler<I, O>): void;
  /** Throws HandlerVersionMissingError when absent — fail closed. */
  get(handlerId: string, version: number): StepHandler;
  has(handlerId: string, version: number): boolean;
}

/**
 * In-memory handler registry. Version conflicts on `register` throw —
 * handler versions are immutable once deployed.
 */
export function createStepHandlerRegistry(): StepHandlerRegistry {
  const handlers = new Map<string, StepHandler>();
  const key = (handlerId: string, version: number) => `${handlerId}@${version}`;
  return {
    register(handler) {
      const k = key(handler.handlerId, handler.version);
      if (handlers.has(k)) {
        throw new Error(`handler already registered: ${k}`);
      }
      handlers.set(k, handler);
    },
    get(handlerId, version) {
      const handler = handlers.get(key(handlerId, version));
      if (!handler) throw new HandlerVersionMissingError(handlerId, version);
      return handler;
    },
    has(handlerId, version) {
      return handlers.has(key(handlerId, version));
    },
  };
}

/** Validates a manifest's structural invariants before it is persisted. */
export function validateWorkflowManifest(manifest: WorkflowManifest): void {
  if (!manifest.workflowId) throw new Error('manifest.workflowId required');
  if (!manifest.version) throw new Error('manifest.version required');
  if (manifest.steps.length === 0) {
    throw new Error('manifest.steps must not be empty');
  }
  const seen = new Set<string>();
  for (const step of manifest.steps) {
    if (!step.stepKey) throw new Error('step.stepKey required');
    if (seen.has(step.stepKey)) {
      throw new Error(`duplicate stepKey: ${step.stepKey}`);
    }
    seen.add(step.stepKey);
    if (!step.handlerId) {
      throw new Error(`step ${step.stepKey}: handlerId required`);
    }
    if (!Number.isInteger(step.handlerVersion) || step.handlerVersion < 1) {
      throw new Error(
        `step ${step.stepKey}: handlerVersion must be a positive integer`,
      );
    }
  }
}
