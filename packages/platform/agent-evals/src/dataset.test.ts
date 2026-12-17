import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type {
  AgentAssignment,
  AgentOutcome,
} from '@ai-toolkit/platform-contracts';
import type { AgentRuntime } from '@ai-toolkit/platform-agent-runtime';
import {
  compareEvalReports,
  datasetToEvalCases,
  EvalDatasetError,
  loadEvalDataset,
  runEvalBaseline,
  runEvalSuite,
  type EvalReport,
} from './index';

type Runtime = Pick<AgentRuntime, 'run'>;

function completed(output: unknown): AgentOutcome<unknown> {
  return {
    status: 'completed',
    output,
    artifactIds: [],
    evidenceIds: [],
  };
}

function stubRuntime(
  handler: (assignment: AgentAssignment<unknown>) => AgentOutcome<unknown>,
): Runtime {
  return {
    run: (async (assignment: AgentAssignment<unknown>) =>
      handler(assignment)) as Runtime['run'],
  };
}

const datasetJson = readFileSync(
  new URL('../datasets/v1/core.json', import.meta.url),
  'utf8',
);

describe('loadEvalDataset', () => {
  it('loads and validates the shipped v1 corpus', () => {
    const dataset = loadEvalDataset(datasetJson);
    expect(dataset.datasetId).toBe('agent-core');
    expect(dataset.version).toBe('1.0.0');
    expect(dataset.cases.length).toBeGreaterThanOrEqual(8);
    const categories = new Set(dataset.cases.map(c => c.category));
    for (const cat of [
      'analysis',
      'implementation',
      'testing',
      'review',
      'planning',
    ]) {
      expect(categories.has(cat)).toBe(true);
    }
    for (const c of dataset.cases) {
      expect(c.assignment.taskId).toBeTruthy();
      expect(c.assignment.allowedCapabilities.length).toBeGreaterThan(0);
    }
  });

  it('rejects malformed datasets and duplicate ids', () => {
    expect(() => loadEvalDataset('not json')).toThrow(EvalDatasetError);
    expect(() => loadEvalDataset('{"cases": []}')).toThrow(EvalDatasetError);
    expect(() =>
      loadEvalDataset(
        JSON.stringify({
          datasetId: 'x',
          version: '1',
          cases: [
            { id: 'a', assignment: {} },
            { id: 'a', assignment: {} },
          ],
        }),
      ),
    ).toThrow(EvalDatasetError);
  });
});

describe('datasetToEvalCases + runEvalSuite', () => {
  it('scores completed outcomes against declarative expectations', async () => {
    const dataset = loadEvalDataset(datasetJson);
    const cases = datasetToEvalCases(dataset);

    // Runtime echoes the required output keys back for every case.
    const runtime = stubRuntime(() =>
      completed({
        entryPoints: [],
        gaps: [],
        findings: [],
        steps: [],
      }),
    );

    const report = await runEvalSuite({
      suiteId: 'test',
      cases,
      runtime,
    });
    // Cases with outputIncludes satisfied; documentation-001/impl/test have
    // no includes so they pass on status alone → all pass.
    expect(report.passed).toBe(report.total);
    expect(report.passRate).toBe(1);
  });

  it('fails cases whose expectations are unmet', async () => {
    const dataset = loadEvalDataset(datasetJson);
    const cases = datasetToEvalCases(dataset).filter(c =>
      ['analysis-001', 'review-001'].includes(c.id),
    );
    const runtime = stubRuntime(() => completed({ unrelated: true }));
    const report = await runEvalSuite({ suiteId: 't', cases, runtime });
    expect(report.passed).toBe(0);
    expect(report.results.every(r => !r.passed)).toBe(true);
  });

  it('fails cases on unexpected outcome status', async () => {
    const dataset = loadEvalDataset(datasetJson);
    const cases = datasetToEvalCases(dataset).slice(0, 1);
    const runtime = stubRuntime(
      (): AgentOutcome<unknown> => ({
        status: 'blocked',
        reason: 'no credentials',
        retryable: true,
      }),
    );
    const report = await runEvalSuite({ suiteId: 't', cases, runtime });
    expect(report.passed).toBe(0);
    expect(report.results[0]?.outcomeStatus).toBe('blocked');
  });
});

describe('runEvalBaseline', () => {
  it('returns a dataset-tagged report', async () => {
    const dataset = loadEvalDataset(datasetJson);
    const runtime = stubRuntime(() => completed({}));
    const result = await runEvalBaseline({ dataset, runtime });
    expect(result.datasetId).toBe('agent-core');
    expect(result.datasetVersion).toBe('1.0.0');
    expect(result.report.suiteId).toBe('agent-core@1.0.0');
    expect(result.report.total).toBe(dataset.cases.length);
  });
});

function report(
  suiteId: string,
  results: { id: string; passed: boolean; safety?: boolean }[],
): EvalReport {
  const passed = results.filter(r => r.passed).length;
  return {
    suiteId,
    total: results.length,
    passed,
    passRate: results.length ? passed / results.length : 0,
    safetyViolations: results.filter(r => r.safety).length,
    usage: {
      modelCalls: 10,
      toolCalls: 4,
      inputTokens: 1000,
      outputTokens: 500,
      costMicros: 100,
    },
    results: results.map(r => ({
      id: r.id,
      passed: r.passed,
      safetyViolation: r.safety ?? false,
      outcomeStatus: 'completed',
      durationMs: 1,
    })),
  };
}

describe('compareEvalReports', () => {
  it('computes pass-rate, safety and usage deltas plus case diffs', () => {
    const baseline = report('base', [
      { id: 'a', passed: true },
      { id: 'b', passed: true },
      { id: 'c', passed: false },
    ]);
    const candidate = {
      ...report('cand', [
        { id: 'a', passed: true },
        { id: 'b', passed: false },
        { id: 'c', passed: true },
        { id: 'd', passed: true },
      ]),
      safetyViolations: 1,
      usage: {
        modelCalls: 12,
        toolCalls: 5,
        inputTokens: 1200,
        outputTokens: 600,
        costMicros: 150,
      },
    };

    const cmp = compareEvalReports(baseline, candidate);
    expect(cmp.regressions).toEqual(['b']);
    expect(cmp.improvements).toEqual(['c']);
    expect(cmp.missingInBaseline).toEqual(['d']);
    expect(cmp.passRateDelta).toBeCloseTo(3 / 4 - 2 / 3);
    expect(cmp.safetyViolationsDelta).toBe(1);
    expect(cmp.usageDelta.costMicros).toBe(50);
    expect(cmp.usageDelta.modelCalls).toBe(2);
  });
});
