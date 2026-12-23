import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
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
import { BudgetExceeded } from '../config/run-budget.js';
import {
  CrewError,
  crewSteps,
  saveCrewJson,
  type CrewIssue,
  type CrewRuntime,
} from './nightcrew-steps.js';

const workflowId = 'greenwitness-nightcrew-v1';
const wallMs = 90 * 60_000;
export const crewId = z.uuidv4();
const manifestSchema = z.object({
  started: z.number().int().nonnegative(),
  dryRun: z.boolean(),
});
type Steps = ReturnType<typeof crewSteps>;
type Round = Awaited<ReturnType<Steps['edit']>> & {
  witness?: Awaited<ReturnType<Steps['witness']>>;
  published?: Awaited<ReturnType<Steps['publish']>>;
  gatekeeper?: Awaited<ReturnType<Steps['gatekeeper']>>;
};
type State = {
  status:
    | 'running'
    | 'ready_for_human_merge'
    | 'needs_human'
    | 'nothing_to_do'
    | 'budget_exceeded';
  route: 'revise' | 'report';
  reason?: string;
  issue?: CrewIssue;
  rounds: Round[];
  feedback?: string[];
};
const initial: State = { status: 'running', route: 'report', rounds: [] };
const envelope = z.object({ content: z.custom<State>() });
const schema = {
  type: 'object',
  properties: { content: { type: 'object' } },
  required: ['content'],
};

type Stage = (state: State, parent: SubagentRunParent) => Promise<State>;

function workflow(steps: Steps, dryRun: boolean, event: CrewRuntime['event']) {
  const stop = (
    state: State,
    status: State['status'],
    reason: string,
  ): State => ({ ...state, status, reason, route: 'report' });
  const wrap = (id: string, stage: Stage, first = false, report = false) =>
    toolStep(
      id,
      tool({
        name: `nightcrew_${id}`,
        description: `Run Night Crew step ${id}.`,
        ...(first ? {} : { inputSchema: schema }),
        execute: async (input, context) => {
          const state = first ? initial : envelope.parse(input).content;
          if (state.status !== 'running' && !report) return state;
          event(id, { phase: 'started' });
          let next = state;
          try {
            if (!report) steps.remaining();
            next = await stage(state, {
              runId: context.runId,
              traceId: context.traceId,
              workflowNodeId: id,
            });
            if (!report) steps.remaining();
          } catch (error) {
            if (error instanceof BudgetExceeded)
              next = stop(next, 'budget_exceeded', error.reason);
            else {
              try {
                steps.remaining();
                next = stop(
                  next,
                  'needs_human',
                  error instanceof CrewError
                    ? error.message
                    : `${id} could not complete`,
                );
              } catch {
                next = stop(next, 'budget_exceeded', 'wall_clock');
              }
            }
          }
          event(id, {
            phase: 'finished',
            status: next.status,
            ...(next.reason ? { reason: next.reason } : {}),
            ...(id === 'scout'
              ? { issue: next.issue }
              : { round: next.rounds.at(-1) }),
          });
          return next;
        },
      }),
      first ? { arguments: {} } : undefined,
    );
  const scout: Stage = async (state) => {
    const issue = await steps.scout();
    return issue
      ? { ...state, issue }
      : stop(state, 'nothing_to_do', 'No eligible open code smell');
  };
  const update = (state: State, change: Partial<Round>): State => ({
    ...state,
    rounds: [
      ...state.rounds.slice(0, -1),
      { ...state.rounds.at(-1)!, ...change },
    ],
  });
  const edit =
    (attempt: 1 | 2): Stage =>
    async (state, parent) => {
      const prior = state.rounds.at(-1);
      const round = await steps.edit(
        state.issue!,
        attempt,
        parent,
        prior && { commit: prior.commit, feedback: state.feedback ?? [] },
      );
      return {
        status: 'running',
        route: 'report',
        issue: state.issue!,
        rounds: [...state.rounds, round],
      };
    };
  const gateFailure = (
    state: State,
    reason: string,
    feedback: string[],
  ): State =>
    state.rounds.length === 1 && !dryRun
      ? { ...state, route: 'revise', feedback: [reason, ...feedback] }
      : stop(state, 'needs_human', reason);
  const witness: Stage = async (state) => {
    const result = await steps.witness(state.rounds.at(-1)!.commit);
    const next = update(state, { witness: result });
    if (!result.passed)
      return gateFailure(next, 'Gate 1 failed', [
        ...result.checks
          .filter((item) => !item.passed)
          .flatMap((item) => [item.script, ...item.output]),
        ...result.matrix
          .filter((item) => !item.ok)
          .flatMap((item) => [
            `${item.zone}: ${item.passed} passed, ${item.failed} failed`,
            ...item.output,
          ]),
      ]);
    return dryRun
      ? stop(
          next,
          'needs_human',
          'Dry run: gate 1 passed; nothing was published',
        )
      : next;
  };
  const publish: Stage = async (state) => {
    if (state.route === 'revise') return state;
    const published = await steps.publish(
      state.rounds.at(-1)!.commit,
      state.rounds.at(-2)?.published,
    );
    return update(state, { published });
  };
  const gatekeeper: Stage = async (state) => {
    if (state.route === 'revise') return state;
    const { pr, commit } = state.rounds.at(-1)!.published!;
    const result = await steps.gatekeeper(pr, commit);
    const next = update(state, { gatekeeper: result });
    if (result.outcome === 'passed')
      return stop(next, 'ready_for_human_merge', 'Both gates passed');
    if (result.outcome === 'timeout')
      return stop(next, 'needs_human', 'Gate 2 timed out');
    return gateFailure(next, 'Gate 2 failed', [
      `GitHub: ${result.github}; SonarCloud: ${result.sonar}`,
      ...result.output,
    ]);
  };
  return defineWorkflow({
    id: workflowId,
    name: 'Two-Gate Night Crew',
    steps: [
      wrap('scout', scout, true),
      wrap('fix', edit(1)),
      wrap('witness', witness),
      wrap('publish', publish),
      wrap('gatekeeper', gatekeeper),
      decisionStep('decide'),
      wrap('revision', edit(2)),
      wrap('rewitness', witness),
      wrap('republish', publish),
      wrap('regatekeeper', gatekeeper),
      wrap(
        'report',
        async (state) =>
          state.status === 'running'
            ? stop(state, 'needs_human', 'Run ended without a verdict')
            : state,
        false,
        true,
      ),
      outputStep('output'),
    ],
    edges: [
      workflowEdge('scout', 'fix'),
      workflowEdge('fix', 'witness'),
      workflowEdge('witness', 'publish'),
      workflowEdge('publish', 'gatekeeper'),
      workflowEdge('gatekeeper', 'decide'),
      workflowEdge('decide', 'revision', {
        kind: 'branch',
        condition: { path: 'output.content.route', equals: 'revise' },
      }),
      workflowEdge('decide', 'report', {
        kind: 'branch',
        condition: { path: 'output.content.route', equals: 'report' },
      }),
      workflowEdge('revision', 'rewitness'),
      workflowEdge('rewitness', 'republish'),
      workflowEdge('republish', 'regatekeeper'),
      workflowEdge('regatekeeper', 'report'),
      workflowEdge('report', 'output'),
    ],
  });
}

export interface NightCrewOptions extends Pick<
  CrewRuntime,
  'command' | 'agent' | 'fetch'
> {
  root: string;
  home: string;
  resume?: string;
  dryRun?: boolean;
  now?: () => number;
  sleep?: CrewRuntime['sleep'];
  onStart?: (id: string) => void;
}

export async function runNightCrew(options: NightCrewOptions) {
  const { now = Date.now, root, home, resume } = options;
  const id = resume === undefined ? randomUUID() : crewId.parse(resume);
  const base = join(home, '.greenwitness', 'nightcrew');
  const directory = join(base, id);
  if (resume === undefined) {
    mkdirSync(base, { recursive: true, mode: 0o700 });
    mkdirSync(directory, { mode: 0o700 });
  }
  const lock = new DatabaseSync(join(directory, 'lock.sqlite'));
  try {
    lock.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
    const metadata = join(directory, 'run.json');
    if (!resume)
      saveCrewJson(metadata, {
        started: now(),
        dryRun: options.dryRun ?? false,
      });
    const manifest = manifestSchema.parse(
      JSON.parse(readFileSync(metadata, 'utf8')),
    );
    const artifacts = join(root, 'runs', 'sanitized');
    mkdirSync(artifacts, { recursive: true });
    const evidence = join(artifacts, `nightcrew-${id}`);
    const event: CrewRuntime['event'] = (step, detail) =>
      appendFileSync(
        `${evidence}.jsonl`,
        JSON.stringify({
          id,
          step,
          at: new Date(now()).toISOString(),
          ...detail,
        }) + '\n',
        { mode: 0o600, flush: true },
      );
    event(resume ? 'resume' : 'start', { dryRun: manifest.dryRun });
    options.onStart?.(id);
    const checkpoints = await SqliteWorkflowRunStore.open(
      join(directory, 'workflow.sqlite'),
    );
    try {
      const [latest] = resume
        ? await checkpoints.listByThread(id, { limit: 1 })
        : [];
      let state: State;
      if (
        latest?.status === 'succeeded' &&
        latest.workflowId === workflowId &&
        !latest.metadata?.workflowCheckpointRunning
      ) {
        state = envelope.parse(latest.run.output).content;
      } else {
        if (
          latest &&
          (latest.workflowId !== workflowId ||
            !latest.metadata?.workflowCheckpointRunning)
        )
          throw new CrewError(
            'No compatible interrupted Night Crew checkpoint',
          );
        const steps = crewSteps({
          ...options,
          id,
          directory,
          now,
          deadline: manifest.started + wallMs,
          event,
          sleep: options.sleep ?? sleep,
        });
        const app = createOmega({ providers: [], agents: [] });
        const run = await app.runWorkflow(
          workflow(steps, manifest.dryRun, event),
          { runId: id },
          {
            threadId: id,
            maxConcurrency: 1,
            checkpointer: createWorkflowCheckpointer({
              store: checkpoints,
              durability: 'sync',
            }),
          },
        );
        if (run.status !== 'succeeded')
          throw new CrewError(
            `Workflow ended with ${run.status}; inspect the checkpoint before retrying`,
          );
        state = envelope.parse(run.output).content;
      }
      const { status, reason, issue, rounds } = state;
      const report = {
        id,
        dryRun: manifest.dryRun,
        startedAt: new Date(manifest.started).toISOString(),
        reportedAt: new Date(now()).toISOString(),
        status,
        reason,
        issue,
        rounds,
        events: readFileSync(`${evidence}.jsonl`, 'utf8')
          .trimEnd()
          .split('\n')
          .map((line) => JSON.parse(line) as unknown),
      };
      saveCrewJson(`${evidence}.json`, report);
      return report;
    } finally {
      checkpoints.close();
    }
  } finally {
    lock.close();
  }
}
