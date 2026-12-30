import { createId, ID_PREFIXES } from '@ai-toolkit/platform-contracts';
import type { MemoryEntry, MemoryStatus, MemoryStore } from './types';

function isExpired(entry: MemoryEntry, now: Date): boolean {
  const policy = entry.revalidation.policy;
  return (
    policy.type === 'ttl' &&
    new Date(policy.expiresAt).getTime() <= now.getTime()
  );
}

/**
 * Computes whether a memory's revalidation policy still holds against
 * `currentRevision`. `until-revision-change` compares against the memory's
 * *last validated* revision (falling back to `sourceRevision`) — a memory
 * observed at rev A stays valid through rev B only if explicitly
 * revalidated, which is the conservative reading of "revalidation policy".
 */
export function memoryIsStale(
  entry: MemoryEntry,
  currentRevision: string,
  now: Date = new Date(),
): boolean {
  if (entry.status === 'retracted') return true;
  if (isExpired(entry, now)) return true;
  const policy = entry.revalidation.policy;
  if (policy.type === 'until-revision-change') {
    const baseline =
      entry.revalidation.lastValidatedRevision ??
      entry.provenance.sourceRevision;
    return baseline !== currentRevision;
  }
  return false;
}

/**
 * In-memory project memory with provenance + revalidation (blueprint
 * `08` §3 `memories`). Writes are explicit API calls only — nothing here
 * autonomously records or acts on memories.
 */
export function createMemoryStore(
  now: () => Date = () => new Date(),
): MemoryStore {
  const entries = new Map<string, MemoryEntry>();

  return {
    async add(input) {
      const stamp = now().toISOString();
      const entry: MemoryEntry = {
        memoryId: createId(ID_PREFIXES.memory),
        projectId: input.projectId,
        kind: input.kind,
        content: input.content,
        provenance: input.provenance,
        revalidation: input.revalidation,
        status: 'active',
        createdAt: stamp,
        updatedAt: stamp,
      };
      entries.set(entry.memoryId, entry);
      return entry;
    },

    async get(memoryId) {
      return entries.get(memoryId);
    },

    async list(projectId, filter = {}) {
      // Note: 'stale' is not a stored status — it is computed per current
      // revision via memoryIsStale(). Filtering by status here matches the
      // stored lifecycle status ('active' | 'retracted') only.
      return [...entries.values()].filter(
        e =>
          e.projectId === projectId &&
          (filter.status === undefined || e.status === filter.status),
      );
    },

    async revalidate(memoryId, revision) {
      const e = entries.get(memoryId);
      if (!e) return undefined;
      const stamp = now().toISOString();
      const updated: MemoryEntry = {
        ...e,
        revalidation: {
          ...e.revalidation,
          lastValidatedAt: stamp,
          lastValidatedRevision: revision,
        },
        status: 'active',
        updatedAt: stamp,
      };
      entries.set(memoryId, updated);
      return updated;
    },

    async retract(memoryId, reason) {
      const e = entries.get(memoryId);
      if (!e) return undefined;
      const updated: MemoryEntry = {
        ...e,
        status: 'retracted',
        retractionReason: reason,
        updatedAt: now().toISOString(),
      };
      entries.set(memoryId, updated);
      return updated;
    },
  };
}
