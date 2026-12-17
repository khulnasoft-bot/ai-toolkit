import type { AgentRuntime } from '@ai-toolkit/platform-agent-runtime';
import type { EvalDataset } from './dataset';
import { datasetToEvalCases } from './dataset';
import { runEvalSuite, type EvalCase, type EvalReport } from './evals';

export const EVAL_BASELINE_SCHEMA_VERSION = '1.0' as const;

export interface EvalBaselineResult {
  schemaVersion: string;
  datasetId: string;
  datasetVersion: string;
  report: EvalReport;
}

/**
 * Baseline runner (P6): executes a versioned dataset through an
 * `AgentRuntime` and returns the report tagged with the dataset identity.
 * Persist the JSON result as the baseline artifact; later runs against the
 * same `datasetId@version` are comparable via `compareEvalReports`.
 */
export async function runEvalBaseline(options: {
  dataset: EvalDataset;
  runtime: Pick<AgentRuntime, 'run'>;
  /** Suite id; defaults to `<datasetId>@<version>`. */
  suiteId?: string;
  /** Pre-built cases override dataset-derived ones (custom scorers). */
  cases?: EvalCase<unknown, unknown>[];
  signal?: AbortSignal;
}): Promise<EvalBaselineResult> {
  const report = await runEvalSuite({
    suiteId:
      options.suiteId ??
      `${options.dataset.datasetId}@${options.dataset.version}`,
    cases: options.cases ?? datasetToEvalCases(options.dataset),
    runtime: options.runtime,
    signal: options.signal,
  });
  return {
    schemaVersion: EVAL_BASELINE_SCHEMA_VERSION,
    datasetId: options.dataset.datasetId,
    datasetVersion: options.dataset.version,
    report,
  };
}
