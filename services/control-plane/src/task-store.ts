import type {
  ApprovalRequest,
  ApprovalRequestStatus,
  EventEnvelope,
  PublicationApproval,
  TaskArtifact,
  TaskSpec,
} from '@ai-toolkit/platform-contracts';
import type { PlanGraph } from '@ai-toolkit/platform-agent-planner';

export interface StoredTask {
  task: TaskSpec;
  events: EventEnvelope[];
}

/** Approval grant persisted against a task; `taskId` is storage metadata. */
export interface StoredApproval extends PublicationApproval {
  taskId: string;
}

/**
 * Durable task store port. The Postgres implementation (with transactional
 * outbox) replaces the in-memory default once the persistence stack is chosen
 * (see architecture/REFACTORING_PLAN.md decision D4).
 */
export interface TaskStore {
  get(taskId: string): Promise<StoredTask | undefined>;
  getPlan(taskId: string): Promise<PlanGraph | undefined>;
  listByProject(projectId: string): Promise<StoredTask[]>;
  /** Tasks in a given status, oldest first — used by worker pollers. */
  listByStatus(status: TaskSpec['status']): Promise<StoredTask[]>;
  insert(record: StoredTask): Promise<void>;
  /**
   * Optional atomic variant of `insert` + `appendEvents(record.events)`:
   * persists the task and its initial events in one transaction.
   */
  insertWithEvents?(record: StoredTask, events: EventEnvelope[]): Promise<void>;
  /** Stores the first plan for a task, returning the stored plan if it exists. */
  savePlan(plan: PlanGraph): Promise<PlanGraph>;
  appendEvents(taskId: string, events: EventEnvelope[]): Promise<void>;
  saveArtifact(artifact: TaskArtifact): Promise<void>;
  listArtifacts(taskId: string): Promise<TaskArtifact[]>;
  getArtifact(
    taskId: string,
    artifactId: string,
  ): Promise<TaskArtifact | undefined>;
  saveApproval(approval: StoredApproval): Promise<void>;
  listApprovals(taskId: string): Promise<StoredApproval[]>;
  /** Upserts an approval request by `requestId`. */
  saveApprovalRequest(request: ApprovalRequest): Promise<void>;
  getApprovalRequest(requestId: string): Promise<ApprovalRequest | undefined>;
  listApprovalRequests(filter?: {
    taskId?: string;
    status?: ApprovalRequestStatus;
  }): Promise<ApprovalRequest[]>;
  /**
   * Persists `next` iff the stored version still equals
   * `expectedVersion`. Returns false on concurrency conflict.
   */
  save(next: TaskSpec, expectedVersion: number): Promise<boolean>;
  /**
   * Optional atomic variant of `save` + `appendEvents`: persists the task
   * update and appends `events` in a single transaction. Stores that cannot
   * provide atomicity omit this; callers fall back to the two-call sequence.
   */
  saveWithEvents?(
    next: TaskSpec,
    expectedVersion: number,
    events: EventEnvelope[],
  ): Promise<boolean>;
}
