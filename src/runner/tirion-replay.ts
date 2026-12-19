import { randomUUID } from 'node:crypto';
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
} from '@future-agi/omega-core';
import { z } from 'zod';
import {
  canonicalZone,
  investigatorResult,
  investigateWithTirion,
  type InvestigatorAttempt,
} from '../agents/investigator.js';
import { runReplayMatrix, type ReplayOptions } from './replay-engine.js';
import {
  digestSchema,
  replayCellSchema,
  replayRunSchema,
  recordedReplayTargetSchema,
  summarize,
} from './replay-target.js';

const workflowId = 'greenwitness-tirion-replay-v1';
const [accepted, inconclusive] = investigatorResult.options;
const matrixResult = accepted.extend({
  id: z.string(),
  target: recordedReplayTargetSchema,
  imageDigest: digestSchema,
  runs: z.array(replayRunSchema),
});
const report = z.object({
  content: z.discriminatedUnion('status', [
    matrixResult.extend({
      matrix: z.array(replayCellSchema),
      exposedZones: z.array(z.string()),
      reproduced: z.boolean(),
      verdict: z.string(),
    }),
    inconclusive,
  ]),
});

interface TirionReplayOptions extends ReplayOptions {
  checkpointPath: string;
  resume: boolean;
  record: (attempt: InvestigatorAttempt) => void;
}

const stepInput = {
  type: 'object',
  properties: { content: { type: 'object' } },
  required: ['content'],
};

export async function checkpointedInvestigatorDecision(
  path: string,
  id: string,
) {
  const checkpoints = await SqliteWorkflowRunStore.open(path);
  try {
    const [latest] = await checkpoints.listByThread(id, { limit: 1 });
    const step = latest?.run.steps.find(
      ({ nodeId, status }) =>
        nodeId === 'investigator' && status === 'succeeded',
    );
    if (latest?.workflowId !== workflowId || !step)
      throw new Error('No checkpointed Phase 6C investigator decision.');
    return z.object({ content: accepted }).parse(step.output).content;
  } finally {
    checkpoints.close();
  }
}

export async function runTirionReplay(options: TirionReplayOptions) {
  const checkpoints = await SqliteWorkflowRunStore.open(options.checkpointPath);
  try {
    if (options.resume) {
      const [latest] = await checkpoints.listByThread(options.id, { limit: 1 });
      if (latest?.workflowId !== workflowId)
        throw new Error('No compatible checkpoint for this replay ID.');
      if (
        latest.status === 'succeeded' &&
        !latest.metadata?.workflowCheckpointRunning
      )
        return report.parse(latest.run.output).content;
      if (!latest.metadata?.workflowCheckpointRunning)
        throw new Error(
          'This replay did not end with an interrupted checkpoint. Start a new replay.',
        );
    }
    const workflow = defineWorkflow({
      id: workflowId,
      name: 'GreenWitness Tirion-supervised historical replay',
      steps: [
        toolStep(
          'investigator',
          tool({
            name: 'investigate_replay_environments',
            description:
              'Supervise a headless Tirion Investigator on read-only historical evidence.',
            execute: (_, context) =>
              investigateWithTirion({
                ...options,
                parent: {
                  runId: context.runId,
                  traceId: context.traceId,
                  workflowNodeId: 'investigator',
                },
              }),
          }),
          { arguments: {} },
        ),
        decisionStep('decision'),
        toolStep(
          'replay',
          tool({
            name: 'replay_selected_environments',
            description:
              'Run the historical matrix in the selected environments and UTC.',
            inputSchema: stepInput,
            execute: (input) => {
              const result = z
                .object({ content: accepted })
                .parse(input).content;
              const zones = [
                'UTC',
                ...result.decision.timeZones.filter(
                  (zone) => canonicalZone(zone) !== 'UTC',
                ),
              ];
              const target = { ...options.target, zones };
              // A resumed matrix must not collide with Docker resources from a killed process.
              return {
                ...result,
                ...runReplayMatrix({
                  ...options,
                  target,
                  executionId: randomUUID(),
                }),
              };
            },
          }),
        ),
        toolStep(
          'verdict',
          tool({
            name: 'evaluate_reproduced_blind_spot',
            description:
              'Compare all repeats against the UTC and fixed-version controls.',
            inputSchema: stepInput,
            execute: (input) => {
              const result = z
                .object({ content: matrixResult })
                .parse(input).content;
              return {
                ...result,
                ...summarize(
                  result.target,
                  result.runs,
                  result.decision.timeZones,
                ),
              };
            },
          }),
        ),
        outputStep('report'),
      ],
      edges: [
        workflowEdge('investigator', 'decision'),
        workflowEdge('decision', 'replay', {
          kind: 'branch',
          condition: { path: 'output.content.status', equals: 'accepted' },
        }),
        workflowEdge('decision', 'report', {
          kind: 'branch',
          condition: { path: 'output.content.status', equals: 'inconclusive' },
        }),
        workflowEdge('replay', 'verdict'),
        workflowEdge('verdict', 'report'),
      ],
    });
    const app = createOmega({ providers: [], agents: [] });
    const run = await app.runWorkflow(
      workflow,
      { replayId: options.id },
      {
        threadId: options.id,
        checkpointer: createWorkflowCheckpointer({
          store: checkpoints,
          durability: 'sync',
        }),
        maxConcurrency: 1,
      },
    );
    if (run.status !== 'succeeded') {
      const failures = run.steps
        .filter((step) => step.status === 'failed')
        .map((step) => `${step.nodeId}: ${step.error}`)
        .join('; ');
      throw new Error(
        `Omega replay ended with ${run.status}. ${failures}`.trim(),
      );
    }
    return report.parse(run.output).content;
  } finally {
    checkpoints.close();
  }
}
