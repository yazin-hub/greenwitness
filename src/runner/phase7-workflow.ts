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
  type SubagentRunParent,
} from '@future-agi/omega-core';
import { z } from 'zod';
import { engineer } from '../agents/engineer.js';
import {
  canonicalZone,
  investigateWithTirion,
  type InvestigatorAttempt,
  type InvestigatorResult,
} from '../agents/investigator.js';
import { verifier } from '../agents/verifier.js';
import {
  BudgetExceeded,
  exceeded,
  type BudgetUsage,
} from '../config/run-budget.js';
import type { Phase7Store } from '../storage/phase7-store.js';
import { initialState, phase7State, type Phase7State } from './phase7-state.js';
import {
  ImageDigestError,
  runReplayMatrix,
  type Execute,
  type ReplayOptions,
} from './replay-engine.js';
import { sanitizeOutput, summarize } from './replay-target.js';

const workflowId = 'greenwitness-phase7-v1';
const envelope = z.object({ content: phase7State });
const stepInput = {
  type: 'object',
  properties: { content: { type: 'object' } },
  required: ['content'],
};

type Agent = 'investigator' | 'engineer' | 'revision';
interface Phase7Options extends ReplayOptions {
  checkpointPath: string;
  resume: boolean;
  evidence: Phase7Store;
  reuseDecision?: () => Promise<
    Extract<InvestigatorResult, { status: 'accepted' }>
  >;
  now?: () => number;
}

function budget(options: Phase7Options) {
  const { id, evidence, now = Date.now } = options;
  const usage = () => evidence.usage(id, now());
  const execute: Execute = (toolName, args, timeout) => {
    const used = usage();
    const remaining = used.limits.wallMs - used.wallMs;
    const clean =
      toolName === 'docker' &&
      (args[0] === 'container' || args[0] === 'image') &&
      args[1] === 'rm';
    if (remaining <= 0 && !clean) throw new BudgetExceeded('wall_clock');
    return options.execute(
      toolName,
      args,
      Math.max(
        1,
        Math.min(timeout, clean ? Math.max(2_000, remaining) : remaining),
      ),
    );
  };
  const forAgent = (agent: Agent) => {
    let call: number | bigint;
    return {
      beforeCall() {
        const used = usage();
        const reason = exceeded(used, true);
        if (reason) throw new BudgetExceeded(reason);
        call = evidence.reserve(id, agent, now());
        return used.limits.wallMs - used.wallMs;
      },
      record(attempt: InvestigatorAttempt) {
        evidence.record(call, attempt);
      },
    };
  };
  return { usage, execute, forAgent };
}

function withBudget(
  state: Phase7State,
  usage: BudgetUsage,
  blocked?: BudgetExceeded,
): Phase7State {
  const reason = blocked?.reason ?? exceeded(usage);
  return reason
    ? { ...state, status: 'budget_exceeded', reason, route: 'report' }
    : state;
}

function evidenceLines(state: Phase7State, paths: readonly string[]) {
  const replay = state.replay;
  const lines = (replay?.runs ?? [])
    .filter(
      (run) =>
        run.version === 'buggy' &&
        run.outcome === 'fail' &&
        replay?.exposedZones.includes(run.tz),
    )
    .flatMap((run) =>
      run.output.filter((line) =>
        /assert|fail|expected|received|get(?:ISO)?Week|^[+-]/i.test(line),
      ),
    );
  return sanitizeOutput([...new Set(lines)].join('\n'), paths, 20);
}

function revisionFeedback(state: Phase7State, paths: readonly string[]) {
  const verification = state.rounds.at(-1)?.verification;
  const lines = verification
    ? [...verification.runs.B, ...verification.runs.C]
        .filter((run) => run.status !== 'pass')
        .flatMap((run) => run.output.split('\n'))
    : [];
  return {
    reason: state.reason,
    outputLines: sanitizeOutput([...new Set(lines)].join('\n'), paths, 20),
  };
}

type Stage = (
  state: Phase7State,
  parent: SubagentRunParent,
) => Phase7State | Promise<Phase7State>;

function workflow(options: Phase7Options) {
  const { usage, execute, forAgent } = budget(options);
  const inputs = { ...options, execute };
  const wrap = (id: string, stage: Stage, first = false) =>
    toolStep(
      id,
      tool({
        name: `phase7_${id}`,
        description: `Run GreenWitness Phase 7 ${id}.`,
        ...(first ? {} : { inputSchema: stepInput }),
        execute: async (input, context) => {
          const prior = first ? initialState : envelope.parse(input).content;
          if (prior.status !== 'running' && id !== 'revision') return prior;
          const ready = withBudget(prior, usage());
          if (ready.status === 'budget_exceeded') return ready;
          try {
            return withBudget(
              await stage(ready, {
                runId: context.runId,
                traceId: context.traceId,
                workflowNodeId: id,
              }),
              usage(),
            );
          } catch (error) {
            if (error instanceof ImageDigestError)
              return {
                ...prior,
                status: 'inconclusive',
                reason: error.message,
                route: 'report',
              };
            if (!(error instanceof BudgetExceeded)) throw error;
            return withBudget(prior, usage(), error);
          }
        },
      }),
      first ? { arguments: {} } : undefined,
    );

  const investigation: Stage = async (state, parent) => {
    const result = options.reuseDecision
      ? await options.reuseDecision()
      : await investigateWithTirion({
          ...inputs,
          ...forAgent('investigator'),
          parent,
        });
    return result.status === 'accepted'
      ? { ...state, decision: result.decision }
      : { ...state, status: result.status, reason: result.reason };
  };
  const replay: Stage = (state) => {
    const decision = state.decision;
    if (!decision) throw new Error('Missing investigator decision.');
    const target = {
      ...options.target,
      zones: [
        'UTC',
        ...decision.timeZones.filter((zone) => canonicalZone(zone) !== 'UTC'),
      ],
    };
    try {
      const matrix = runReplayMatrix({
        ...inputs,
        target,
        executionId: randomUUID(),
      });
      const summary = summarize(target, matrix.runs, decision.timeZones);
      const result = { ...state, replay: { ...matrix, ...summary } };
      return summary.reproduced
        ? result
        : {
            ...result,
            status: 'inconclusive',
            reason: 'blind_spot_not_reproduced',
          };
    } catch (error) {
      if (error instanceof BudgetExceeded || error instanceof ImageDigestError)
        throw error;
      return {
        ...state,
        status: 'inconclusive',
        reason: 'replay_infrastructure',
      };
    }
  };
  const edit =
    (revision: boolean): Stage =>
    async (state, parent) => {
      if (!state.decision || !state.replay)
        throw new Error('Missing replay evidence.');
      const previous = revision ? state.rounds.at(-1)?.candidate : undefined;
      const result = await engineer(
        {
          decision: state.decision,
          exposedZones: state.replay.exposedZones,
          assertionLines: evidenceLines(state, options.pathsToRedact),
          ...(revision
            ? { feedback: revisionFeedback(state, options.pathsToRedact) }
            : {}),
        },
        {
          ...inputs,
          ...forAgent(revision ? 'revision' : 'engineer'),
          parent,
          attempt: revision ? 2 : 1,
          ...(previous ? { previousPatch: previous.patch } : {}),
        },
      );
      if (result.status !== 'ready')
        return {
          ...state,
          status: result.status,
          reason: result.reason,
          route: 'report',
        };
      return {
        ...state,
        status: 'running',
        route: 'report',
        rounds: [
          ...state.rounds,
          {
            candidate: { patch: result.patch, files: result.files },
            verification: null,
          },
        ],
      };
    };
  const verify =
    (revision: boolean): Stage =>
    (state) => {
      const round = state.rounds.at(-1);
      if (!round) throw new Error('Missing candidate patch.');
      const execution = randomUUID();
      const iteration = state.rounds.length;
      const result = verifier(round.candidate, {
        ...inputs,
        record: (condition, runs) =>
          options.evidence.condition(
            options.id,
            execution,
            iteration,
            condition,
            runs,
          ),
      });
      options.evidence.verdict(
        options.id,
        execution,
        iteration,
        result.verdict,
      );
      return {
        ...state,
        ...result.verdict,
        route:
          !revision && result.verdict.status === 'rejected'
            ? 'revise'
            : 'report',
        rounds: [
          ...state.rounds.slice(0, -1),
          { ...round, verification: result },
        ],
      };
    };
  return defineWorkflow({
    id: workflowId,
    name: 'GreenWitness Engineer and deterministic Verifier',
    steps: [
      wrap('investigator', investigation, true),
      wrap('replay', replay),
      wrap('engineer', edit(false)),
      wrap('verifier', verify(false)),
      decisionStep('decision'),
      wrap('revision', edit(true)),
      wrap('reverify', verify(true)),
      outputStep('report'),
    ],
    edges: [
      workflowEdge('investigator', 'replay'),
      workflowEdge('replay', 'engineer'),
      workflowEdge('engineer', 'verifier'),
      workflowEdge('verifier', 'decision'),
      workflowEdge('decision', 'revision', {
        kind: 'branch',
        condition: { path: 'output.content.route', equals: 'revise' },
      }),
      workflowEdge('decision', 'report', {
        kind: 'branch',
        condition: { path: 'output.content.route', equals: 'report' },
      }),
      workflowEdge('revision', 'reverify'),
      workflowEdge('reverify', 'report'),
    ],
  });
}

export async function runPhase7(options: Phase7Options) {
  const checkpoints = await SqliteWorkflowRunStore.open(options.checkpointPath);
  try {
    if (options.resume) {
      const [latest] = await checkpoints.listByThread(options.id, { limit: 1 });
      if (
        latest?.status === 'succeeded' &&
        latest.workflowId === workflowId &&
        !latest.metadata?.workflowCheckpointRunning
      )
        return envelope.parse(latest.run.output).content;
      if (
        latest &&
        (latest.workflowId !== workflowId ||
          !latest.metadata?.workflowCheckpointRunning)
      )
        throw new Error('No compatible interrupted Phase 7 checkpoint.');
    }
    const app = createOmega({ providers: [], agents: [] });
    const run = await app.runWorkflow(
      workflow(options),
      { runId: options.id },
      {
        threadId: options.id,
        maxConcurrency: 1,
        checkpointer: createWorkflowCheckpointer({
          store: checkpoints,
          durability: 'sync',
        }),
      },
    );
    if (run.status !== 'succeeded')
      throw new Error(
        `Phase 7 workflow ended with ${run.status}: ${run.steps
          .filter((step) => step.status === 'failed')
          .map((step) => step.nodeId)
          .join(', ')}`,
      );
    return envelope.parse(run.output).content;
  } finally {
    checkpoints.close();
  }
}
