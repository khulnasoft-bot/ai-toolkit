import type {
  ApprovalRequest,
  TaskArtifact,
  TaskSpec,
} from '@ai-toolkit/platform-contracts';
import type { EventEnvelope } from '@ai-toolkit/platform-contracts';
import type { PlanGraph } from '@ai-toolkit/platform-agent-planner';
import type { StoredApproval, StoredTask, TaskStore } from './task-store';

/** Development/test store. Not durable — do not use in production. */
export function createInMemoryTaskStore(): TaskStore {
  const tasks = new Map<string, StoredTask>();
  const plans = new Map<string, PlanGraph>();
  const artifacts = new Map<string, TaskArtifact[]>();
  const approvals = new Map<string, StoredApproval[]>();
  const approvalRequests = new Map<string, ApprovalRequest>();

  return {
    async get(taskId) {
      const record = tasks.get(taskId);
      return record
        ? { task: record.task, events: [...record.events] }
        : undefined;
    },
    async getPlan(taskId) {
      return plans.get(taskId);
    },
    async listByProject(projectId) {
      return [...tasks.values()]
        .filter(t => t.task.projectId === projectId)
        .map(t => ({ task: t.task, events: [...t.events] }));
    },
    async listByStatus(status) {
      return [...tasks.values()]
        .filter(t => t.task.status === status)
        .map(t => ({ task: t.task, events: [...t.events] }));
    },
    async insert(record) {
      tasks.set(record.task.taskId, {
        task: record.task,
        events: [...record.events],
      });
    },
    async insertWithEvents(record, events) {
      tasks.set(record.task.taskId, {
        task: record.task,
        events: [...events],
      });
    },
    async savePlan(plan) {
      const existing = plans.get(plan.taskId);
      if (existing) return existing;
      plans.set(plan.taskId, plan);
      return plan;
    },
    async appendEvents(taskId, events: EventEnvelope[]) {
      const record = tasks.get(taskId);
      if (record) record.events.push(...events);
    },
    async saveArtifact(artifact) {
      const list = artifacts.get(artifact.taskId) ?? [];
      list.push(artifact);
      artifacts.set(artifact.taskId, list);
    },
    async listArtifacts(taskId) {
      return [...(artifacts.get(taskId) ?? [])];
    },
    async getArtifact(taskId, artifactId) {
      return (artifacts.get(taskId) ?? []).find(
        a => a.artifactId === artifactId,
      );
    },
    async saveApproval(approval) {
      const list = approvals.get(approval.taskId) ?? [];
      list.push(approval);
      approvals.set(approval.taskId, list);
    },
    async listApprovals(taskId) {
      return [...(approvals.get(taskId) ?? [])];
    },
    async saveApprovalRequest(request) {
      approvalRequests.set(request.requestId, { ...request });
    },
    async getApprovalRequest(requestId) {
      const request = approvalRequests.get(requestId);
      return request ? { ...request } : undefined;
    },
    async listApprovalRequests(filter = {}) {
      return [...approvalRequests.values()]
        .filter(
          r =>
            (!filter.taskId || r.taskId === filter.taskId) &&
            (!filter.status || r.status === filter.status),
        )
        .map(r => ({ ...r }));
    },
    async save(next: TaskSpec, expectedVersion: number) {
      const record = tasks.get(next.taskId);
      if (!record || record.task.version !== expectedVersion) return false;
      record.task = next;
      return true;
    },
    async saveWithEvents(next, expectedVersion, events) {
      const record = tasks.get(next.taskId);
      if (!record || record.task.version !== expectedVersion) return false;
      record.task = next;
      record.events.push(...events);
      return true;
    },
  };
}
