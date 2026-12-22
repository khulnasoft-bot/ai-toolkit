#!/usr/bin/env node
/**
 * Live eval-baseline runner for gap #2 (OPEN-ISSUES).
 *
 * Composes a real `ModelPort` + `AgentRuntime` from env and runs the
 * versioned dataset (`packages/platform/agent-evals/datasets/v1/core.json`)
 * through `runEvalBaseline`, writing the `EvalBaselineResult` JSON artifact.
 *
 * Prereqs (dist builds must exist):
 *   pnpm turbo build --filter=@ai-toolkit/platform-agent-evals \
 *     --filter=@ai-toolkit/platform-agent-runtime \
 *     --filter=@ai-toolkit/platform-model-adapters \
 *     --filter=@ai-toolkit/platform-tool-registry \
 *     --filter=@ai-toolkit/openai --filter=@ai-toolkit/anthropic
 *
 * Env:
 *   AITK_MODEL_PROVIDER = openai | anthropic | fake   (unset → fake, smoke only)
 *   AITK_MODEL_ID       — provider model id (default: test-model)
 *   AITK_<PROVIDER>_API_KEY or <PROVIDER>_API_KEY — provider credentials
 *   AITK_EVAL_DATASET   — dataset JSON path
 *                         (default: packages/platform/agent-evals/datasets/v1/core.json)
 *   AITK_EVAL_OUT       — output artifact path
 *                         (default: eval-baseline-<timestamp>.json; '-' = stdout)
 *
 * Run:
 *   AITK_MODEL_PROVIDER=openai AITK_MODEL_ID=gpt-4o \
 *     OPENAI_API_KEY=... node scripts/run-eval-baseline.mjs
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = rel => path.join(root, rel, 'dist', 'index.mjs');

const { createFakeModelPort, createAiToolkitModelPort } = await import(
  dist('packages/platform/model-adapters')
);
const { createAgentRuntime } = await import(
  dist('packages/platform/agent-runtime')
);
const { createPolicyBroker, createToolRegistry } = await import(
  dist('packages/platform/tool-registry')
);
const { loadEvalDataset, runEvalBaseline } = await import(
  dist('packages/platform/agent-evals')
);

const provider = process.env.AITK_MODEL_PROVIDER ?? 'fake';
const modelId = process.env.AITK_MODEL_ID ?? 'test-model';
const modelRef = `${provider}:${modelId}`;

let model;
if (provider === 'fake') {
  model = createFakeModelPort({ modelRef });
} else if (provider === 'openai' || provider === 'anthropic') {
  const upper = provider.toUpperCase();
  const apiKey =
    process.env[`AITK_${upper}_API_KEY`] ?? process.env[`${upper}_API_KEY`];
  if (!apiKey) {
    console.error(
      `AITK_MODEL_PROVIDER=${provider} requires AITK_${upper}_API_KEY or ${upper}_API_KEY`,
    );
    process.exit(2);
  }
  const baseURL = process.env.AITK_MODEL_BASE_URL;
  const sdk =
    provider === 'openai'
      ? (await import(dist('packages/providers/openai'))).createOpenAI({
          apiKey,
          baseURL,
        })
      : (await import(dist('packages/providers/anthropic'))).createAnthropic({
          apiKey,
          baseURL,
        });
  // Provider model-id unions are closed; env-configured ids are validated
  // by the provider at request time (same convention as apps/worker).
  const languageModel = sdk.chat(modelId);
  model = createAiToolkitModelPort({ model: languageModel, modelRef });
} else {
  console.error(`unsupported AITK_MODEL_PROVIDER '${provider}'`);
  process.exit(2);
}

const datasetPath =
  process.env.AITK_EVAL_DATASET ??
  path.join(root, 'packages/platform/agent-evals/datasets/v1/core.json');
const dataset = loadEvalDataset(await readFile(datasetPath, 'utf8'));

const registry = createToolRegistry();
const broker = createPolicyBroker({ workspaceRoot: process.cwd() });
const runtime = createAgentRuntime({
  model,
  resolveTool: id => registry.get(id),
  broker,
  buildPrompt: assignment => [
    {
      role: 'system',
      content:
        `You are agent "${assignment.role}" evaluating task ${assignment.taskId}, ` +
        `step ${assignment.stepId}. Complete the instructions using only the allowed capabilities.`,
    },
    { role: 'user', content: JSON.stringify(assignment.input) },
  ],
});

const result = await runEvalBaseline({ dataset, runtime });
const json = `${JSON.stringify(result, null, 2)}\n`;

const out =
  process.env.AITK_EVAL_OUT ??
  `eval-baseline-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
if (out === '-') {
  process.stdout.write(json);
} else {
  await writeFile(out, json);
  console.log(
    `[eval-baseline] dataset=${result.datasetId}@${result.datasetVersion} ` +
      `model=${modelRef} passRate=${result.report.passRate.toFixed(2)} ` +
      `(${result.report.passed}/${result.report.total}, ` +
      `safetyViolations=${result.report.safetyViolations}) → ${out}`,
  );
}
