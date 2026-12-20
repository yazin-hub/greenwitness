import { LocalSandbox, SqliteWorkflowRunStore } from '@future-agi/omega-core';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defaultRunLimits, parseRunLimits } from '../src/config/run-budget.js';
import {
  greenwitnessCli,
  localGreenwitness,
  localPhase7,
} from '../src/runner/greenwitness.js';
import { replayTarget } from '../src/runner/replay-target.js';
import { localTirionReplay } from '../src/runner/replay.js';
import { mockAgent, mockPhase7 } from './fixtures/phase7.js';
import { decision, mockReplay } from './fixtures/tirion-replay.js';

let temp: string;
let root: string;
let home: string;
const args = ['--target', 'date-fns-isoweek'];
beforeEach(() => {
  temp = mkdtempSync(join(realpathSync(tmpdir()), 'greenwitness-phase7-'));
  root = join(temp, 'root');
  home = join(temp, 'home');
  mkdirSync(root);
  mkdirSync(join(home, '.greenwitness', 'cache', 'date-fns.git'), {
    recursive: true,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(temp, { recursive: true, force: true });
});

function inputs(execute = mockPhase7()) {
  return { root, home, execute, command: {}, onStart: vi.fn() };
}
function agent() {
  return vi
    .spyOn(LocalSandbox.prototype, 'run')
    .mockImplementation(async (command) => mockAgent(command));
}

it('revises at most once with sanitized verifier evidence and prints/persists the whole pipeline', async () => {
  const calls = agent();
  const config = inputs(mockPhase7(1));
  const out = vi.fn();
  const error = vi.fn();
  expect(
    await greenwitnessCli(
      args,
      (command) => localGreenwitness({ ...config, command }),
      out,
      error,
      [],
    ),
  ).toBe(0);
  expect(error).not.toHaveBeenCalled();
  expect(calls).toHaveBeenCalledTimes(3);
  const revisedPrompt = calls.mock.calls[2]?.[0].args?.[1];
  expect(revisedPrompt).toContain('The previous candidate is already applied');
  expect(revisedPrompt).toContain('failure_unrelated');
  expect(revisedPrompt).toContain('unrelated failure TOKEN=[redacted]');
  expect(revisedPrompt).not.toContain('synthetic');
  const output = out.mock.calls.flat().join('\n');
  expect(output).toMatch(
    /AI zones:[\s\S]*Replay matrix:[\s\S]*Patch summary:[\s\S]*Verifier:[\s\S]*Verdict: accepted[\s\S]*Budget usage: 3\/4/,
  );
  const id = config.onStart.mock.calls[0]?.[0];
  const report = readFileSync(
    join(root, 'runs', 'sanitized', `phase7-${id}.json`),
    'utf8',
  );
  expect(report).toContain('failure_unrelated');
  const timestamped = z
    .looseObject({ startedAt: z.iso.datetime(), finishedAt: z.iso.datetime() })
    .refine(({ startedAt, finishedAt }) => startedAt <= finishedAt);
  const reportRounds = z.object({
    rounds: z.array(
      z.object({
        verification: z.object({
          runs: z.object({
            A: z.array(timestamped).length(3),
            B: z.array(timestamped).length(3),
            C: z.array(timestamped).length(3),
          }),
        }),
      }),
    ),
  });
  const saved = reportRounds.safeParse(JSON.parse(report));
  expect(saved.success, saved.error?.message).toBe(true);
  expect(JSON.parse(report).rounds[1].verification.imageDigest).toBe(
    replayTarget.expectedImageDigest,
  );
  expect(report).not.toContain('synthetic');
  expect(
    readFileSync(
      join(root, 'runs', 'sanitized', `phase7-${id}-2.patch`),
      'utf8',
    ),
  ).toContain('diff --git');
  const db = new DatabaseSync(join(root, '.local', 'experiments.sqlite'), {
    readOnly: true,
  });
  try {
    expect(
      db
        .prepare(
          'SELECT agent, input_tokens FROM phase7_agent_calls ORDER BY id',
        )
        .all(),
    ).toEqual([
      { agent: 'investigator', input_tokens: 410 },
      { agent: 'engineer', input_tokens: 410 },
      { agent: 'revision', input_tokens: 410 },
    ]);
    const stored = db
      .prepare(
        'SELECT iteration, condition, evidence FROM phase7_verifier_conditions ORDER BY iteration, condition',
      )
      .all();
    expect(stored).toHaveLength(6);
    for (const row of stored) {
      const condition = z.enum(['A', 'B', 'C']).parse(row.condition);
      const iteration = z.number().parse(row.iteration);
      expect(JSON.parse(String(row.evidence))).toEqual(
        saved.data?.rounds[iteration - 1]?.verification.runs[condition],
      );
    }
    expect(
      db.prepare('SELECT status FROM phase7_verdicts ORDER BY iteration').all(),
    ).toEqual([{ status: 'rejected' }, { status: 'accepted' }]);
  } finally {
    db.close();
  }
});

it('re-verifies the latest saved patch as a separate linked record without calling Tirion or replay', async () => {
  const calls = agent();
  const original = inputs(mockPhase7(1));
  await localPhase7(original);
  const sourceRunId: string = original.onStart.mock.calls[0]?.[0];
  const artifacts = join(root, 'runs', 'sanitized');
  const originalPath = join(artifacts, `phase7-${sourceRunId}.json`);
  const originalReport = readFileSync(originalPath, 'utf8');
  rmSync(join(artifacts, `phase7-${sourceRunId}-1.patch`));
  calls.mockClear();
  const execute = vi.fn(mockPhase7(0, undefined, false));
  const config = inputs(execute);
  const out = vi.fn();
  const error = vi.fn();
  expect(
    await greenwitnessCli(
      ['--verify-patch', sourceRunId],
      (command) => localGreenwitness({ ...config, command }),
      out,
      error,
      [],
    ),
  ).toBe(0);
  expect(error).not.toHaveBeenCalled();
  expect(out.mock.calls.flat().join('\n')).toMatch(
    /Verifier-only run:[\s\S]*A \| pass[\s\S]*B \| fail[\s\S]*C \| pass[\s\S]*Verdict: accepted/,
  );
  expect(calls).not.toHaveBeenCalled();
  expect(
    execute.mock.calls
      .filter(([tool, args]) => tool === 'docker' && args[0] === 'run')
      .map(([, args]) => args.slice(-3)),
  ).toEqual(Array(9).fill(['bash', '-x', 'scripts/test/tz.sh']));
  expect(
    execute.mock.calls.filter(
      ([tool, args]) => tool === 'git' && args.includes('fetch'),
    ),
  ).toHaveLength(0);
  const id: string = config.onStart.mock.calls[0]?.[0];
  expect(id).not.toBe(sourceRunId);
  expect(readFileSync(originalPath, 'utf8')).toBe(originalReport);
  const report = readFileSync(
    join(artifacts, `phase7-verification-${id}.json`),
    'utf8',
  );
  expect(JSON.parse(report)).toMatchObject({
    id,
    sourceRunId,
    iteration: 2,
    verification: {
      imageDigest: replayTarget.expectedImageDigest,
      verdict: { status: 'accepted' },
    },
  });
  const db = new DatabaseSync(join(root, '.local', 'experiments.sqlite'), {
    readOnly: true,
  });
  try {
    expect(
      db
        .prepare(
          'SELECT run_id, iteration, status FROM phase7_verdicts WHERE execution_id = ?',
        )
        .get(id),
    ).toEqual({ run_id: sourceRunId, iteration: 2, status: 'accepted' });
    expect(
      db
        .prepare(
          'SELECT condition FROM phase7_verifier_conditions WHERE execution_id = ? ORDER BY condition',
        )
        .all(id),
    ).toEqual([{ condition: 'A' }, { condition: 'B' }, { condition: 'C' }]);
    expect(
      db.prepare('SELECT COUNT(*) AS count FROM phase7_agent_calls').get(),
    ).toEqual({ count: 3 });
  } finally {
    db.close();
  }
});

it.each([
  [undefined, 'No saved Phase 7 report'],
  [
    { id: 'f91cc404-56d9-4c8e-8466-72fdc9a5f610', rounds: [] },
    'does not match the run ID',
  ],
  [{ rounds: [] }, 'no saved candidate patch'],
  [{ rounds: [{}] }, 'candidate patch is missing'],
] as const)(
  'reports missing or inconsistent patch evidence without launching a subprocess: %j',
  async (report, message) => {
    const id = 'd3da95a2-a2e4-4ed5-b5be-3237f3b29227';
    const dir = join(root, 'runs', 'sanitized');
    mkdirSync(dir, { recursive: true });
    if (report)
      writeFileSync(
        join(dir, `phase7-${id}.json`),
        JSON.stringify({ id, ...report }),
      );
    const execute = vi.fn(mockPhase7());
    const config = inputs(execute);
    const calls = agent();
    const error = vi.fn();
    expect(
      await greenwitnessCli(
        ['--verify-patch', id],
        (command) => localGreenwitness({ ...config, command }),
        vi.fn(),
        error,
        [],
      ),
    ).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining(message));
    expect(execute).not.toHaveBeenCalled();
    expect(calls).not.toHaveBeenCalled();
  },
);

it('prints a digest mismatch in Phase 7 instead of hiding it as a replay failure', async () => {
  const calls = agent();
  const mock = mockPhase7();
  const execute = vi.fn<typeof mock>((tool, args, timeout) =>
    tool === 'docker'
      ? {
          exitCode: 0,
          output: JSON.stringify([`node@sha256:${'0'.repeat(64)}`]),
        }
      : mock(tool, args, timeout),
  );
  const { summary } = await localPhase7(inputs(execute));
  expect(summary.status).toBe('inconclusive');
  expect(summary.reason).toContain(`Digest mismatch for ${replayTarget.image}`);
  expect(execute.mock.calls.filter(([tool]) => tool === 'docker')).toHaveLength(
    1,
  );
  expect(calls).toHaveBeenCalledOnce();
});

it('reports an infrastructure verdict without revising', async () => {
  const calls = agent();
  const execute = mockPhase7(0, () => {
    throw new Error('test fixture interrupted the patch check');
  });
  const { summary } = await localPhase7(inputs(execute));
  expect(summary).toMatchObject({
    status: 'inconclusive',
    reason: 'infrastructure',
  });
  expect(summary.rounds).toHaveLength(1);
  expect(calls).toHaveBeenCalledTimes(2);
});

it('reports the second rejection without a second revision', async () => {
  const calls = agent();
  const { summary } = await localPhase7(inputs(mockPhase7(2)));
  expect(summary).toMatchObject({
    status: 'rejected',
    reason: 'failure_unrelated',
  });
  expect(summary.rounds).toHaveLength(2);
  expect(calls).toHaveBeenCalledTimes(3);
});

it.each([
  ['tirion_calls', { calls: 2 }, 2],
  ['input_tokens', { inputTokens: 409 }, 1],
] as const)(
  'stops cleanly at the %s budget',
  async (reason, overrides, expected) => {
    const calls = agent();
    const result = await localPhase7({
      ...inputs(mockPhase7(1)),
      limits: { ...defaultRunLimits, ...overrides },
    });
    expect(result.summary).toMatchObject({ status: 'budget_exceeded', reason });
    expect(result.budget.calls).toBe(expected);
    expect(calls).toHaveBeenCalledTimes(expected);
  },
);

it('caps the process/agent timeout and stops on wall time', async () => {
  let clock = 0;
  const calls = vi
    .spyOn(LocalSandbox.prototype, 'run')
    .mockImplementation(async (command) => {
      clock = 1_500;
      return mockAgent(command);
    });
  const execute = vi.fn(mockPhase7());
  const result = await localPhase7({
    ...inputs(execute),
    now: () => clock,
    limits: { ...defaultRunLimits, wallMs: 1_500 },
  });
  expect(result.summary).toMatchObject({
    status: 'budget_exceeded',
    reason: 'wall_clock',
  });
  expect(calls.mock.calls[0]?.[0].timeoutMs).toBe(1_500);
  expect(
    execute.mock.calls.every(
      ([tool, , timeout]) => tool === 'git' && timeout === 1_500,
    ),
  ).toBe(true);
});

it('reuses a Phase 6C accepted decision and does not repeat agents on a completed resume', async () => {
  const calls = agent();
  const mark = vi.fn();
  await localTirionReplay(root, home, mockReplay(), mark);
  const sourceReplay: string = mark.mock.calls[0]?.[0];
  calls.mockClear();
  const config = inputs();
  const result = await localPhase7({
    ...config,
    command: { fromReplay: sourceReplay },
  });
  expect(result.summary).toMatchObject({ status: 'accepted', decision });
  expect(calls).toHaveBeenCalledOnce();
  const execute = vi.fn(mockPhase7());
  const again = await localPhase7({
    ...config,
    execute,
    command: { resume: config.onStart.mock.calls[0]?.[0] },
  });
  expect(again).toEqual(result);
  expect(calls).toHaveBeenCalledOnce();
  expect(execute).not.toHaveBeenCalled();
});

it('resumes an interrupted checkpoint after the Engineer without re-calling either agent', async () => {
  const child = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'tests/fixtures/interrupt-phase7.ts', root, home],
    {
      encoding: 'utf8',
      timeout: 12_000,
      env: { PATH: process.env.PATH, OMEGA_TELEMETRY: '0' },
    },
  );
  expect(child.signal, child.stderr).toBe('SIGKILL');
  const id = readFileSync(join(root, 'phase7-id'), 'utf8');
  const store = await SqliteWorkflowRunStore.open(
    join(root, '.local', 'phase7', id, 'checkpoints.sqlite'),
  );
  try {
    const [latest] = await store.listByThread(id, { limit: 1 });
    expect(latest?.metadata?.workflowCheckpointRunning).toBeTruthy();
    expect(latest?.run.steps).toEqual(
      expect.arrayContaining(
        ['investigator', 'replay', 'engineer'].map((nodeId) =>
          expect.objectContaining({ nodeId, status: 'succeeded' }),
        ),
      ),
    );
  } finally {
    store.close();
  }
  const calls = agent();
  const result = await localPhase7({
    ...inputs(mockPhase7(0, undefined, false)),
    command: { resume: id },
  });
  expect(result.summary.status).toBe('accepted');
  expect(result.budget.calls).toBe(2);
  expect(calls).not.toHaveBeenCalled();
}, 20_000);

it('rejects invalid CLI invocations and validates budget config without echoing values', async () => {
  const error = vi.fn();
  const run = vi.fn();
  expect(
    await greenwitnessCli(
      [...args, '--resume', 'bad'],
      run,
      vi.fn(),
      error,
      [],
    ),
  ).toBe(2);
  expect(
    await greenwitnessCli(['--verify-patch', 'bad'], run, vi.fn(), error, []),
  ).toBe(2);
  expect(run).not.toHaveBeenCalled();
  expect(error).toHaveBeenCalledWith(expect.stringContaining('Usage:'));
  expect(parseRunLimits({})).toEqual(defaultRunLimits);
  expect(parseRunLimits({ GREENWITNESS_MAX_WALL_MINUTES: ' 3 ' }).wallMs).toBe(
    180_000,
  );
  expect(() =>
    parseRunLimits({ GREENWITNESS_MAX_INPUT_TOKENS: 'secret' }),
  ).toThrow('GREENWITNESS_MAX_INPUT_TOKENS must be a positive integer');
});
