import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createOmega,
  createWorkflowCheckpointer,
  decisionStep,
  defineWorkflow,
  outputStep,
  SqliteWorkflowRunStore,
  tool,
  toolStep,
  workflowEdge,
  type JsonObject,
} from '@future-agi/omega-core';
import { z } from 'zod';
import { parseCoverage, rankCandidates } from '../experiments/coverage.js';
import { ExperimentStore } from '../storage/experiment-store.js';
import { runBaseline, type Baseline } from './baseline.js';
import { openStateLock, stateRoot } from './baseline-state.js';
import { inspectRepository } from './repository.js';

export const workflowVersion = 'greenwitness-investigation-v1';
const routes = [
  'baseline-failed',
  'inconclusive',
  'candidates',
  'complete',
] as const;
const baselineResult = z.object({
  status: z.enum(['passed', 'failed']),
  exitCode: z.number().nullable(),
  signal: z.string().nullable(),
  diagnostics: z.array(z.string()),
  reportPath: z.string(),
});
const fileCoverage = z.object({
  file: z.string(),
  lines: z.number(),
  covered: z.number(),
  percent: z.number().nullable(),
  uncovered: z.array(z.number()),
});
const analysisResult = z.object({
  baseline: baselineResult,
  outcome: z.enum(routes),
  reason: z.string(),
  coverage: z
    .object({
      files: z.array(fileCoverage),
      missing: z.array(z.string()),
      lines: z.number(),
      covered: z.number(),
      percent: z.number().nullable(),
    })
    .nullable(),
});

function analyze(
  root: string,
  sources: string[],
  baseline: Baseline,
): z.infer<typeof analysisResult> {
  if (baseline.status === 'failed')
    return {
      baseline,
      outcome: 'baseline-failed',
      reason: 'Baseline tests did not succeed.',
      coverage: null,
    };
  try {
    const info = lstatSync(baseline.reportPath, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size === 0 || info.size > 8 * 1024 * 1024)
      return {
        baseline,
        outcome: 'inconclusive',
        reason:
          'Coverage report is missing, empty, oversized, or not a regular file.',
        coverage: null,
      };
    const coverage = parseCoverage(
      readFileSync(baseline.reportPath, 'utf8'),
      root,
      sources,
    );
    if (coverage.missing.length > 0 || coverage.percent === null)
      return {
        baseline,
        outcome: 'inconclusive',
        reason:
          'Coverage is missing for source files or has no coverable lines.',
        coverage,
      };
    return coverage.lines === coverage.covered
      ? {
          baseline,
          coverage,
          outcome: 'complete',
          reason:
            'All reported coverable lines ran; this does not prove test adequacy.',
        }
      : {
          baseline,
          coverage,
          outcome: 'candidates',
          reason:
            'Uncovered lines are investigation leads, not evidence of a bug.',
        };
  } catch {
    return {
      baseline,
      outcome: 'inconclusive',
      reason: 'Coverage report is invalid or unreadable.',
      coverage: null,
    };
  }
}

export type Command =
  { mode: 'start' } | { mode: 'resume' | 'status'; id: string };
interface InvestigationOptions {
  root: string;
  directory: string;
  baseline?: (root: string, directory: string) => Baseline | Promise<Baseline>;
  onStart?: (id: string) => void;
  signal?: AbortSignal;
}

export async function investigate(
  options: InvestigationOptions,
  command: Command,
): Promise<JsonObject> {
  if (process.env.GREENWITNESS_BASELINE === '1' || process.env.VITEST)
    throw new Error('Investigation cannot start from a test subprocess.');
  return runInvestigation(options, command);
}

// Test integration calls this entry with a fixed fixture baseline instead of invoking npm again.
export async function runInvestigation(
  {
    root,
    directory: stateDirectory,
    baseline,
    onStart,
    signal,
  }: InvestigationOptions,
  command: Command,
): Promise<JsonObject> {
  const directory = stateRoot(stateDirectory, true);
  const lock = openStateLock(directory, 'execution-lock.sqlite');
  try {
    if (command.mode !== 'status') {
      try {
        lock.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
        const baselineLock = openStateLock(directory, 'baseline-lock.sqlite');
        try {
          baselineLock.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
        } finally {
          baselineLock.close();
        }
      } catch {
        throw new Error(
          'Another investigation holds the execution lock, or the lock database is unavailable.',
        );
      }
    }
    const experiments = new ExperimentStore(
      join(directory, '..', 'experiments.sqlite'),
    );
    try {
      const checkpoints = await SqliteWorkflowRunStore.open(
        join(directory, 'checkpoints.sqlite'),
      );
      try {
        const evidence = experiments.investigations();
        const prior =
          command.mode === 'start' ? undefined : evidence.get(command.id);
        if (command.mode !== 'start' && !prior)
          throw new Error('Unknown investigation run ID.');
        if (command.mode === 'status' && prior) {
          const history = await checkpoints.listByThread(prior.runId, {
            limit: 1,
          });
          const current = history[0];
          return {
            ...prior,
            checkpoint: current
              ? {
                  status: current.metadata?.workflowCheckpointRunning
                    ? 'interrupted-or-running'
                    : current.status,
                  phase: current.run.checkpoints.at(-1)?.phase ?? null,
                  steps: current.run.steps.map(({ nodeId, status }) => ({
                    nodeId,
                    status,
                  })),
                }
              : null,
          };
        }
        const repository = inspectRepository(root);
        const identity = prior ?? {
          runId: randomUUID(),
          startedAt: new Date().toISOString(),
          revision: repository.revision,
          fingerprint: repository.fingerprint,
          workflowVersion,
        };
        if (
          identity.revision !== repository.revision ||
          identity.fingerprint !== repository.fingerprint ||
          identity.workflowVersion !== workflowVersion
        )
          throw new Error(
            'Unsafe resume: repository revision, investigation inputs, or workflow version changed.',
          );
        if (!prior) evidence.start(identity);
        onStart?.(identity.runId);
        const latest = (
          await checkpoints.listByThread(identity.runId, { limit: 1 })
        )[0];
        if (prior?.report && latest?.status === 'succeeded')
          return prior.report;
        if (latest && !latest.metadata?.workflowCheckpointRunning)
          throw new Error(
            'This run did not end with an interrupted checkpoint. Inspect its status and start a new run.',
          );
        const checkInputs = () => {
          const current = inspectRepository(root);
          if (
            current.fingerprint !== identity.fingerprint ||
            current.revision !== identity.revision
          )
            throw new Error('Repository inputs changed during investigation.');
        };
        const inspect = tool({
          name: 'inspect_repository',
          description: 'Record trusted repository inputs.',
          execute: () => {
            checkInputs();
            return repository;
          },
        });
        const verify = tool({
          name: 'verify_baseline',
          description: 'Run the fixed coverage baseline.',
          execute: async () => {
            checkInputs();
            const result = baseline
              ? await baseline(root, directory)
              : await runBaseline(root, directory, signal);
            return { ...result };
          },
        });
        const stepInput = {
          type: 'object',
          properties: { content: { type: 'object' } },
          required: ['content'],
          additionalProperties: true,
        };
        const measure = tool({
          name: 'measure_coverage',
          description: 'Read fresh line coverage.',
          inputSchema: stepInput,
          execute: (input) =>
            analyze(
              root,
              repository.sources,
              baselineResult.parse(input.content),
            ),
        });
        const wrap = z.object({ content: analysisResult });
        const routeTools = routes.map((route) =>
          toolStep(
            route,
            tool({
              name: `report_${route.replace('-', '_')}`,
              description: `Prepare the ${route} result.`,
              inputSchema: stepInput,
              execute: (input) => {
                const result = wrap.parse(input).content;
                if (result.outcome !== route)
                  throw new Error('Unexpected investigation route.');
                const candidates =
                  route === 'candidates' && result.coverage
                    ? rankCandidates(result.coverage.files)
                    : [];
                return {
                  ...result,
                  candidates,
                  nextChecks:
                    candidates.length > 0
                      ? [
                          'Review the highest-ranked uncovered lines and add a focused test for an observable behavior.',
                        ]
                      : route === 'baseline-failed'
                        ? [
                            'Reproduce and diagnose the failing baseline before interpreting coverage.',
                          ]
                        : route === 'inconclusive'
                          ? [
                              'Check Vitest LCOV output and source mapping, then rerun.',
                            ]
                          : [
                              'Review assertions and boundary cases; line coverage alone does not establish correctness.',
                            ],
                };
              },
            }),
          ),
        );
        const persist = tool({
          name: 'persist_investigation',
          description: 'Save evidence atomically.',
          inputSchema: stepInput,
          execute: (input) => {
            checkInputs();
            const outcome = analysisResult.shape.outcome.parse(
              wrap.parse(input).content.outcome,
            );
            const result = z
              .object({ content: z.record(z.string(), z.json()) })
              .parse(input).content;
            return evidence.complete(identity.runId, {
              ...result,
              ...identity,
              repository,
              finishedAt: new Date().toISOString(),
              completedStages: [
                'inspect',
                'baseline',
                'coverage',
                'decision',
                outcome,
                'persist',
              ],
            });
          },
        });
        const workflow = defineWorkflow({
          id: workflowVersion,
          name: 'GreenWitness repository investigation',
          steps: [
            toolStep('inspect', inspect, { arguments: {} }),
            toolStep('baseline', verify, { arguments: {} }),
            toolStep('coverage', measure),
            decisionStep('decision'),
            ...routeTools,
            toolStep('persist', persist),
            outputStep('report'),
          ],
          edges: [
            workflowEdge('inspect', 'baseline'),
            workflowEdge('baseline', 'coverage'),
            workflowEdge('coverage', 'decision'),
            ...routes.flatMap((route) => [
              workflowEdge('decision', route, {
                kind: 'branch',
                condition: { path: 'output.content.outcome', equals: route },
              }),
              workflowEdge(route, 'persist'),
            ]),
            workflowEdge('persist', 'report'),
          ],
        });
        const app = createOmega({ providers: [], agents: [] });
        const run = await app.runWorkflow(
          workflow,
          { investigationId: identity.runId },
          {
            threadId: identity.runId,
            checkpointer: createWorkflowCheckpointer({
              store: checkpoints,
              durability: 'sync',
            }),
            maxConcurrency: 1,
            onEvent(event) {
              // Before a durable checkpoint, Omega can legitimately allocate a
              // new run ID. After one exists, native recovery keeps that ID.
              if (event.kind === 'workflow.started' && !latest)
                evidence.bindUncheckpointedOmegaRun(
                  identity.runId,
                  event.workflowRunId,
                );
            },
          },
        );
        const report = evidence.get(identity.runId)?.report;
        if (run.status !== 'succeeded' || !report)
          throw new Error(
            `Omega workflow ended with ${run.status} before producing a report (run ${identity.runId}): ${run.steps
              .filter((step) => step.status === 'failed')
              .map((step) => `${step.nodeId}: ${step.error}`)
              .join('; ')}`,
          );
        return report;
      } finally {
        checkpoints.close();
      }
    } finally {
      experiments.close();
    }
  } finally {
    lock.close();
  }
}
