import { LocalSandbox, SqliteWorkflowRunStore } from '@future-agi/omega-core';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { defaultRunLimits, parseRunLimits } from '../src/config/run-budget.js';
import { greenwitnessCli, localPhase7 } from '../src/runner/greenwitness.js';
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
      (command) => localPhase7({ ...config, command }),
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
    expect(
      db.prepare('SELECT condition FROM phase7_verifier_conditions').all(),
    ).toHaveLength(6);
    expect(
      db.prepare('SELECT status FROM phase7_verdicts ORDER BY iteration').all(),
    ).toEqual([{ status: 'rejected' }, { status: 'accepted' }]);
  } finally {
    db.close();
  }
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
