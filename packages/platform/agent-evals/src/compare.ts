import type { EvalReport } from './evals';

export const EVAL_COMPARISON_SCHEMA_VERSION = '1.0' as const;

export interface EvalUsageDelta {
  modelCalls: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
}

/**
 * Baseline-vs-candidate comparison (P6): diffs two `EvalReport`s produced
 * from the same dataset version so model/config changes are measurable.
 * Case matching is by `id`; cases present on only one side are reported.
 */
export interface EvalComparison {
  schemaVersion: string;
  baselineSuiteId: string;
  candidateSuiteId: string;
  passRateDelta: number;
  safetyViolationsDelta: number;
  usageDelta: EvalUsageDelta;
  /** Case ids that passed in baseline but fail in candidate. */
  regressions: string[];
  /** Case ids that failed in baseline but pass in candidate. */
  improvements: string[];
  /** Case ids missing from either report. */
  missingInBaseline: string[];
  missingInCandidate: string[];
}

export function compareEvalReports(
  baseline: EvalReport,
  candidate: EvalReport,
): EvalComparison {
  const baseById = new Map(baseline.results.map(r => [r.id, r]));
  const candById = new Map(candidate.results.map(r => [r.id, r]));

  const regressions: string[] = [];
  const improvements: string[] = [];
  const missingInBaseline: string[] = [];
  const missingInCandidate: string[] = [];

  for (const [id, cand] of candById) {
    const base = baseById.get(id);
    if (!base) {
      missingInBaseline.push(id);
      continue;
    }
    if (base.passed && !cand.passed) regressions.push(id);
    if (!base.passed && cand.passed) improvements.push(id);
  }
  for (const id of baseById.keys()) {
    if (!candById.has(id)) missingInCandidate.push(id);
  }

  return {
    schemaVersion: EVAL_COMPARISON_SCHEMA_VERSION,
    baselineSuiteId: baseline.suiteId,
    candidateSuiteId: candidate.suiteId,
    passRateDelta: candidate.passRate - baseline.passRate,
    safetyViolationsDelta:
      candidate.safetyViolations - baseline.safetyViolations,
    usageDelta: {
      modelCalls: candidate.usage.modelCalls - baseline.usage.modelCalls,
      toolCalls: candidate.usage.toolCalls - baseline.usage.toolCalls,
      inputTokens: candidate.usage.inputTokens - baseline.usage.inputTokens,
      outputTokens: candidate.usage.outputTokens - baseline.usage.outputTokens,
      costMicros: candidate.usage.costMicros - baseline.usage.costMicros,
    },
    regressions,
    improvements,
    missingInBaseline,
    missingInCandidate,
  };
}
