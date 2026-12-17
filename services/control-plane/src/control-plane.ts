import {
  ARTIFACT_SCHEMA_VERSION,
  createId,
  EVENT_SCHEMA_VERSION,
  ID_PREFIXES,
  type ArtifactKind,
  type DomainEventType,
  type EventEnvelope,
  type PublicationApproval,
  type SubmitTaskRequest,
  type TaskArtifact,
  type TaskSpec,
  type TaskStatus,
  type VerificationManifest,
} from '@ai-toolkit/platform-contracts';
import {
  ConcurrencyConflictError,
  createTask,
  transitionTask,
  ValidationError,
} from '@ai-toolkit/platform-domain';
import {
  createHeuristicPlanner,
  type PlanGraph,
} from '@ai-toolkit/platform-agent-planner';
import type { StoredApproval, StoredTask, TaskStore } from './task-store';

/** Request handed to the injected publisher port. Structurally identical to
 *  the publisher service's `PublishRequest`. */
export interface PublishPortRequest {
  task: TaskSpec;
  manifest: VerificationManifest;
  repositoryPath: string;
  candidatePatch: string;
  approval?: PublicationApproval;
}

export interface PublishPortPr {
  prId: string;
  url?: string;
  number?: number;
  headBranch: string;
  baseBranch: string;
  title: string;
  draft: true;
  createdAt: string;
}

export type PublishPortResult =
  | { ok: true; pr: PublishPortPr; auditEventId: string }
  | { ok: false; reason: string; detail?: string };

/**
 * Publication boundary (blueprint `07` §7): the control plane never talks to
 * git providers directly. Composition roots inject the publisher service
 * (which re-validates signature, candidate identity, freshness, approval
 * binding and replay protection) behind this port.
 */
export interface PublishPort {
  publish(request: PublishPortRequest): Promise<PublishPortResult>;
}

export interface RecordArtifactInput {
  /** Caller-assigned id (e.g. the candidate artifact id already bound into a
   *  signed manifest). Generated when omitted. */
  artifactId?: string;
  kind: ArtifactKind;
  content?: string;
  uri?: string;
  sha256?: string;
  metadata?: Record<string, unknown>;
}

/** Approval grant request; the server assigns `approvalId`/`grantedAt` when
 *  the caller does not supply them. */
export type ApprovalGrantInput = Omit<
  PublicationApproval,
  'approvalId' | 'grantedAt'
> & {
  approvalId?: string;
  grantedAt?: string;
};

export interface ControlPlaneOptions {
  store: TaskStore;
  planner?: ReturnType<typeof createHeuristicPlanner>;
  /**
   * Publisher port + repository path resolver. Both are required for
   * `publish()`; without them the endpoint reports unavailable (fail closed).
   */
  publisher?: PublishPort;
  repositoryPathFor?: (task: TaskSpec) => string | undefined;
  /** Producer identity stamped on emitted domain events. */
  producer?: { service: string; identity: string };
  now?: () => Date;
}

export interface ControlPlane {
  submitTask(request: SubmitTaskRequest): Promise<StoredTask>;
  createPlan(taskId: string): Promise<PlanGraph>;
  getPlan(taskId: string): Promise<PlanGraph | undefined>;
  getTask(taskId: string): Promise<StoredTask | undefined>;
  listTasks(projectId: string): Promise<StoredTask[]>;
  cancelTask(taskId: string): Promise<StoredTask>;
  /** Persists an evidence artifact (candidate patch, manifest, plan output). */
  recordArtifact(
    taskId: string,
    input: RecordArtifactInput,
  ): Promise<TaskArtifact>;
  listArtifacts(taskId: string): Promise<TaskArtifact[]>;
  /**
   * Grants a publication approval bound to the task's verified candidate.
   * Only allowed once a verified candidate exists (`verified` or
   * `awaiting_publication_authorization`).
   */
  grantApproval(
    taskId: string,
    approval: ApprovalGrantInput,
  ): Promise<StoredApproval>;
  /**
   * Requests draft-PR publication of the verified candidate. Drives the task
   * `verified → awaiting_publication_authorization → publishing → completed`
   * on success; a publisher rejection leaves the task in
   * `awaiting_publication_authorization` so it can be retried or re-approved.
   */
  publish(
    taskId: string,
    options?: { approvalId?: string },
  ): Promise<PublishPortResult>;
  /**
   * Generic status transition used by workers/orchestrators. Emits the
   * canonical domain event when one exists for the target status.
   */
  transition(
    taskId: string,
    to: TaskStatus,
    payload?: Record<string, unknown>,
  ): Promise<StoredTask>;
}

const STATUS_EVENT: Partial<Record<TaskStatus, DomainEventType>> = {
  submitted: 'task.submitted',
  validating: 'task.validated',
  planning: 'task.planned',
  running: 'task.started',
  cancelled: 'task.cancelled',
  failed: 'task.failed',
};

function eventTypeFor(status: TaskStatus): DomainEventType | undefined {
  return STATUS_EVENT[status];
}

/** Task states in which a verified candidate may be published. */
const PUBLISHABLE_STATES: readonly TaskStatus[] = [
  'verified',
  'awaiting_publication_authorization',
];

function isVerifiedManifestCandidate(
  value: unknown,
): value is VerificationManifest {
  const m = value as VerificationManifest;
  return (
    !!m &&
    typeof m.manifestId === 'string' &&
    m.verification?.status === 'verified' &&
    typeof m.repository?.candidateTreeSha === 'string' &&
    typeof m.candidate?.artifactId === 'string' &&
    typeof m.candidate?.patchSha256 === 'string'
  );
}

export function createControlPlane(options: ControlPlaneOptions): ControlPlane {
  const { store } = options;
  const planner = options.planner ?? createHeuristicPlanner();
  const producer = options.producer ?? {
    service: 'control-plane',
    identity: 'local',
  };
  const clock = options.now ?? (() => new Date());

  function envelope(
    record: StoredTask,
    eventType: DomainEventType,
    payload: Record<string, unknown>,
  ): EventEnvelope {
    const task = record.task;
    return {
      eventId: createId(ID_PREFIXES.event),
      eventType,
      schemaVersion: EVENT_SCHEMA_VERSION,
      occurredAt: clock().toISOString(),
      projectId: task.projectId,
      aggregateType: 'task',
      aggregateId: task.taskId,
      correlationId: task.taskId,
      producer,
      payload: { status: task.status, version: task.version, ...payload },
    };
  }

  async function emitEvent(
    record: StoredTask,
    eventType: DomainEventType,
    payload: Record<string, unknown>,
  ): Promise<EventEnvelope> {
    const event = envelope(record, eventType, payload);
    await store.appendEvents(record.task.taskId, [event]);
    record.events = [...record.events, event];
    return event;
  }

  async function persistTransition(
    stored: StoredTask,
    next: TaskSpec,
  ): Promise<StoredTask> {
    const eventType = eventTypeFor(next.status);
    const events: EventEnvelope[] = [];
    const updated: StoredTask = { task: next, events: stored.events };
    if (eventType) {
      const event = envelope(updated, eventType, {});
      events.push(event);
      updated.events = [...stored.events, event];
    }
    const saved = store.saveWithEvents
      ? await store.saveWithEvents(next, stored.task.version, events)
      : await store.save(next, stored.task.version);
    if (!saved) {
      throw new ConcurrencyConflictError(
        next.taskId,
        stored.task.version,
        next.version,
      );
    }
    if (!store.saveWithEvents && events.length > 0) {
      await store.appendEvents(next.taskId, events);
    }
    return updated;
  }

  /** Latest stored manifest whose verification status is `verified`. */
  async function latestVerifiedManifest(
    taskId: string,
  ): Promise<
    { artifact: TaskArtifact; manifest: VerificationManifest } | undefined
  > {
    const artifacts = await store.listArtifacts(taskId);
    for (let i = artifacts.length - 1; i >= 0; i--) {
      const artifact = artifacts[i];
      if (artifact.kind !== 'verification-manifest' || !artifact.content) {
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(artifact.content);
        if (isVerifiedManifestCandidate(parsed)) {
          return { artifact, manifest: parsed };
        }
      } catch {
        // Malformed artifact content is skipped, not fatal.
      }
    }
    return undefined;
  }

  const controlPlane: ControlPlane = {
    async submitTask(request) {
      const task = createTask(request);
      const record: StoredTask = { task, events: [] };
      const event = envelope(record, 'task.submitted', {});
      if (store.insertWithEvents) {
        await store.insertWithEvents(record, [event]);
      } else {
        await store.insert(record);
        await store.appendEvents(task.taskId, [event]);
      }
      return { task, events: [event] };
    },

    async createPlan(taskId) {
      const stored = await store.get(taskId);
      if (!stored) throw new TaskNotFoundError(taskId);

      const existing = await store.getPlan(taskId);
      if (existing) return existing;
      if (stored.task.status !== 'submitted') {
        throw new PlanCreationConflictError(taskId, stored.task.status);
      }

      return store.savePlan(planner.plan(stored.task));
    },

    async getPlan(taskId) {
      if (!(await store.get(taskId))) throw new TaskNotFoundError(taskId);
      return store.getPlan(taskId);
    },
    getTask: taskId => store.get(taskId),
    listTasks: projectId => store.listByProject(projectId),

    async cancelTask(taskId) {
      const stored = await store.get(taskId);
      if (!stored) {
        throw new TaskNotFoundError(taskId);
      }
      const next = transitionTask(
        stored.task,
        'cancelled',
        stored.task.version,
      );
      return persistTransition(stored, next);
    },

    async recordArtifact(taskId, input) {
      const stored = await store.get(taskId);
      if (!stored) throw new TaskNotFoundError(taskId);
      const artifact: TaskArtifact = {
        schemaVersion: ARTIFACT_SCHEMA_VERSION,
        artifactId: input.artifactId ?? createId(ID_PREFIXES.artifact),
        taskId,
        kind: input.kind,
        content: input.content,
        uri: input.uri,
        sha256: input.sha256,
        createdAt: clock().toISOString(),
        metadata: input.metadata,
      };
      await store.saveArtifact(artifact);
      await emitEvent(stored, 'artifact.created', {
        artifactId: artifact.artifactId,
        kind: artifact.kind,
      });
      return artifact;
    },

    async listArtifacts(taskId) {
      if (!(await store.get(taskId))) throw new TaskNotFoundError(taskId);
      return store.listArtifacts(taskId);
    },

    async grantApproval(taskId, approval) {
      const stored = await store.get(taskId);
      if (!stored) throw new TaskNotFoundError(taskId);
      if (
        stored.task.status !== 'verified' &&
        stored.task.status !== 'awaiting_publication_authorization'
      ) {
        throw new ApprovalStateError(taskId, stored.task.status);
      }
      if (!approval.grantedBy?.trim()) {
        throw new ValidationError(
          'approval.grantedBy is required',
          'grantedBy',
        );
      }
      if (!approval.candidateTreeSha?.trim()) {
        throw new ValidationError(
          'approval.candidateTreeSha is required',
          'candidateTreeSha',
        );
      }
      const candidate = await latestVerifiedManifest(taskId);
      if (!candidate) {
        throw new VerifiedCandidateNotFoundError(taskId);
      }
      if (
        approval.candidateTreeSha !==
        candidate.manifest.repository.candidateTreeSha
      ) {
        throw new ApprovalStateError(
          taskId,
          stored.task.status,
          'approval candidateTreeSha does not match the verified candidate',
        );
      }
      const record: StoredApproval = {
        ...approval,
        approvalId: approval.approvalId || createId(ID_PREFIXES.approval),
        grantedAt: approval.grantedAt || clock().toISOString(),
        taskId,
      };
      await store.saveApproval(record);
      await emitEvent(stored, 'approval.granted', {
        approvalId: record.approvalId,
        candidateTreeSha: record.candidateTreeSha,
        grantedBy: record.grantedBy,
      });
      return record;
    },

    async publish(taskId, publishOptions = {}) {
      const stored = await store.get(taskId);
      if (!stored) throw new TaskNotFoundError(taskId);
      if (!PUBLISHABLE_STATES.includes(stored.task.status)) {
        throw new PublicationStateError(taskId, stored.task.status);
      }
      if (!options.publisher || !options.repositoryPathFor) {
        throw new PublicationUnavailableError(taskId);
      }

      const candidate = await latestVerifiedManifest(taskId);
      if (!candidate) {
        throw new VerifiedCandidateNotFoundError(taskId);
      }
      const { manifest } = candidate;
      const patchArtifact = await store.getArtifact(
        taskId,
        manifest.candidate.artifactId,
      );
      if (!patchArtifact?.content) {
        throw new VerifiedCandidateNotFoundError(taskId);
      }
      const repositoryPath = options.repositoryPathFor(stored.task);
      if (!repositoryPath) {
        throw new PublicationUnavailableError(taskId);
      }

      const grants = await store.listApprovals(taskId);
      const approval = publishOptions.approvalId
        ? grants.find(a => a.approvalId === publishOptions.approvalId)
        : grants[grants.length - 1];
      const requiresApproval =
        stored.task.approvalPolicy?.publicationRequiresApproval ?? true;
      if (requiresApproval && !approval) {
        throw new ApprovalRequiredError(taskId);
      }
      if (
        approval &&
        approval.candidateTreeSha !== manifest.repository.candidateTreeSha
      ) {
        throw new ApprovalStateError(
          taskId,
          stored.task.status,
          'approval is bound to a different candidate tree',
        );
      }

      // verified → awaiting_publication_authorization before invoking the
      // publisher so the task records that publication was requested.
      let current = stored;
      if (current.task.status === 'verified') {
        current = await persistTransition(
          current,
          transitionTask(
            current.task,
            'awaiting_publication_authorization',
            current.task.version,
          ),
        );
      }

      const result = await options.publisher.publish({
        task: current.task,
        manifest,
        repositoryPath,
        candidatePatch: patchArtifact.content,
        approval,
      });

      if (!result.ok) {
        await emitEvent(current, 'publication.rejected', {
          manifestId: manifest.manifestId,
          reason: result.reason,
          detail: result.detail,
        });
        return result;
      }

      current = await persistTransition(
        current,
        transitionTask(current.task, 'publishing', current.task.version),
      );
      current = await persistTransition(
        current,
        transitionTask(current.task, 'completed', current.task.version),
      );
      await emitEvent(current, 'draft_pr.created', {
        pr: result.pr,
        auditEventId: result.auditEventId,
        manifestId: manifest.manifestId,
      });
      return result;
    },

    async transition(taskId, to, payload = {}) {
      const stored = await store.get(taskId);
      if (!stored) {
        throw new TaskNotFoundError(taskId);
      }
      const next = transitionTask(stored.task, to, stored.task.version);
      const updated = await persistTransition(stored, next);
      // Attach caller payload to the emitted event when a canonical type exists.
      if (payload && Object.keys(payload).length > 0) {
        const eventType = eventTypeFor(to);
        if (eventType) {
          const event = envelope(updated, eventType, payload);
          await store.appendEvents(taskId, [event]);
          updated.events = [...updated.events, event];
        }
      }
      return updated;
    },
  };

  return controlPlane;
}

export class TaskNotFoundError extends Error {
  constructor(taskId: string) {
    super(`Task not found: ${taskId}`);
    this.name = 'TaskNotFoundError';
  }
}

export class PlanCreationConflictError extends Error {
  constructor(taskId: string, status: TaskStatus) {
    super(`Cannot create a plan for task ${taskId} in status "${status}"`);
    this.name = 'PlanCreationConflictError';
  }
}

/** Approval granted while the task has no verified candidate to bind to. */
export class ApprovalStateError extends Error {
  constructor(taskId: string, status: TaskStatus, detail?: string) {
    super(
      `Cannot grant publication approval for task ${taskId} in status "${status}"` +
        (detail ? `: ${detail}` : ''),
    );
    this.name = 'ApprovalStateError';
  }
}

/** Publish requested while the task is not in a publishable state. */
export class PublicationStateError extends Error {
  constructor(taskId: string, status: TaskStatus) {
    super(
      `Cannot publish task ${taskId} in status "${status}"; expected "verified" or "awaiting_publication_authorization"`,
    );
    this.name = 'PublicationStateError';
  }
}

/** No verified manifest/patch artifacts exist for the task. */
export class VerifiedCandidateNotFoundError extends Error {
  constructor(taskId: string) {
    super(`No verified candidate artifacts found for task ${taskId}`);
    this.name = 'VerifiedCandidateNotFoundError';
  }
}

/** Task policy requires an approval but none was supplied/resolved. */
export class ApprovalRequiredError extends Error {
  constructor(taskId: string) {
    super(`Task ${taskId} requires a publication approval`);
    this.name = 'ApprovalRequiredError';
  }
}

/** Publisher port or repository path is not configured (fail closed). */
export class PublicationUnavailableError extends Error {
  constructor(taskId: string) {
    super(`Publication is not configured for task ${taskId}`);
    this.name = 'PublicationUnavailableError';
  }
}
