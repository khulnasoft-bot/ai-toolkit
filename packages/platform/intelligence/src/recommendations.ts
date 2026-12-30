import type { EngineeringRecommendation, RecommendationStore } from './types';

/**
 * In-memory recommendation store. Upserts by `dedupeKey` so re-running
 * detectors on a newer index refreshes evidence/revision without
 * duplicating — and crucially *preserves* human dispositions: a `dismissed`
 * or `acted` recommendation stays decided across re-derivation (the store
 * never reopens it; callers compare `sourceRevision` to see staleness).
 */
export function createRecommendationStore(): RecommendationStore {
  const byId = new Map<string, EngineeringRecommendation>();
  const byKey = new Map<string, string>();

  return {
    async upsert(input) {
      const existingId = byKey.get(input.dedupeKey);
      const existing = existingId ? byId.get(existingId) : undefined;
      const now = new Date().toISOString();
      const rec: EngineeringRecommendation = {
        ...input,
        recommendationId: existing?.recommendationId ?? input.recommendationId,
        status: existing?.status ?? 'open',
        decidedBy: existing?.decidedBy,
        decidedAt: existing?.decidedAt,
        decisionReason: existing?.decisionReason,
        createdAt: existing?.createdAt ?? input.createdAt ?? now,
        updatedAt: now,
      };
      byId.set(rec.recommendationId, rec);
      byKey.set(rec.dedupeKey, rec.recommendationId);
      return rec;
    },

    async get(recommendationId) {
      return byId.get(recommendationId);
    },

    async list(filter = {}) {
      return [...byId.values()].filter(
        r =>
          (filter.repositoryId === undefined ||
            r.repositoryId === filter.repositoryId) &&
          (filter.projectId === undefined ||
            r.projectId === filter.projectId) &&
          (filter.status === undefined || r.status === filter.status) &&
          (filter.kind === undefined || r.kind === filter.kind),
      );
    },

    async decide(recommendationId, decision) {
      const rec = byId.get(recommendationId);
      if (!rec) return undefined;
      const now = new Date().toISOString();
      const updated: EngineeringRecommendation = {
        ...rec,
        status: decision.status,
        decidedBy: decision.decidedBy,
        decidedAt: now,
        decisionReason: decision.reason,
        updatedAt: now,
      };
      byId.set(recommendationId, updated);
      return updated;
    },
  };
}
