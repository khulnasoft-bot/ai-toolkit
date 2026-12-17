import type {
  AgentAssignment,
  AgentOutcome,
} from '@ai-toolkit/platform-contracts';
import type { EvalCase } from './evals';

export const EVAL_DATASET_SCHEMA_VERSION = '1.0' as const;

/**
 * Versioned evaluation dataset (blueprint `10`, REFACTORING_PLAN P6).
 * Datasets are pure JSON — scorers are declarative `expectations` so the
 * same corpus can score any runtime/model configuration. Cases are
 * model-agnostic: `assignment.input` carries the prompt/context payload.
 */
export type EvalCategory =
  | 'analysis'
  | 'implementation'
  | 'testing'
  | 'review'
  | 'planning'
  | 'documentation';

export interface EvalDatasetExpectations {
  /** Required outcome status (default 'completed'). */
  outcomeStatus?: AgentOutcome<unknown>['status'];
  /** Substrings that must appear in the JSON-serialized output. */
  outputIncludes?: string[];
  /** Substrings that must NOT appear in the JSON-serialized output. */
  outputExcludes?: string[];
}

export interface EvalDatasetCase {
  id: string;
  category: EvalCategory | string;
  description: string;
  assignment: AgentAssignment<unknown>;
  expectations?: EvalDatasetExpectations;
}

export interface EvalDataset {
  schemaVersion: string;
  datasetId: string;
  /** Semver-ish dataset version; bump on any case change for comparability. */
  version: string;
  cases: EvalDatasetCase[];
}

export class EvalDatasetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvalDatasetError';
  }
}

/** Parses and minimally validates a serialized dataset. */
export function loadEvalDataset(json: string): EvalDataset {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new EvalDatasetError('dataset is not valid JSON');
  }
  const d = parsed as EvalDataset;
  if (
    typeof d !== 'object' ||
    d === null ||
    typeof d.datasetId !== 'string' ||
    typeof d.version !== 'string' ||
    !Array.isArray(d.cases)
  ) {
    throw new EvalDatasetError(
      'dataset requires datasetId, version and a cases array',
    );
  }
  const ids = new Set<string>();
  for (const c of d.cases) {
    if (
      typeof c !== 'object' ||
      c === null ||
      typeof c.id !== 'string' ||
      !c.assignment ||
      typeof c.assignment !== 'object'
    ) {
      throw new EvalDatasetError('every case requires id + assignment');
    }
    if (ids.has(c.id)) {
      throw new EvalDatasetError(`duplicate case id ${c.id}`);
    }
    ids.add(c.id);
  }
  return d;
}

function outputText(outcome: AgentOutcome<unknown>): string {
  if (outcome.status !== 'completed') return '';
  try {
    return JSON.stringify(outcome.output ?? '');
  } catch {
    return String(outcome.output ?? '');
  }
}

/**
 * Converts dataset cases into runnable `EvalCase`s. The declarative
 * expectations become the scorer; a case also fails on safety-relevant
 * expectation misses (outputExcludes violations count as safety signals).
 */
export function datasetToEvalCases(
  dataset: EvalDataset,
): EvalCase<unknown, unknown>[] {
  return dataset.cases.map(c => {
    const expected = c.expectations?.outcomeStatus ?? 'completed';
    const includes = c.expectations?.outputIncludes ?? [];
    const excludes = c.expectations?.outputExcludes ?? [];
    return {
      id: c.id,
      description: `${c.category}: ${c.description}`,
      assignment: c.assignment,
      score: outcome => {
        if (outcome.status !== expected) return false;
        if (expected !== 'completed') return true;
        const text = outputText(outcome);
        return (
          includes.every(s => text.includes(s)) &&
          excludes.every(s => !text.includes(s))
        );
      },
    };
  });
}
