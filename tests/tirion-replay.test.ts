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
import { localTirionReplay, replayCli } from '../src/runner/replay.js';
import {
  replayTarget,
  summarize,
  type ReplayRun,
} from '../src/runner/replay-target.js';
import {
  decision,
  mockReplay,
  mockResult,
  tirionResult,
} from './fixtures/tirion-replay.js';

let temp: string;
let root: string;
let home: string;
const args = ['--target', replayTarget.id, '--investigator', 'tirion'];
beforeEach(() => {
  temp = mkdtempSync(
    join(realpathSync(tmpdir()), 'greenwitness-tirion-replay-'),
  );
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

function launch(final = decision) {
  return vi
    .spyOn(LocalSandbox.prototype, 'run')
    .mockImplementation(async (command) =>
      mockResult(command, {
        ...tirionResult,
        final_text: JSON.stringify(final),
      }),
    );
}

it('runs the AI matrix with a UTC baseline, prints the decision first and persists redacted SQLite evidence', async () => {
  const spawn = launch({
    ...decision,
    rationale: 'Use contrasts. TOKEN=synthetic',
  });
  const execute = vi.fn(mockReplay());
  const started = vi.fn();
  const out = vi.fn();
  const error = vi.fn();
  const run = vi.fn(() => localTirionReplay(root, home, execute, started));
  expect(await replayCli(args, run, out, error, [])).toBe(0);
  expect(run).toHaveBeenCalledWith({ investigator: true });
  expect(spawn).toHaveBeenCalledOnce();
  expect(error).not.toHaveBeenCalled();
  expect(out.mock.calls.slice(0, 3)).toEqual([
    ['AI-chosen zones: Europe/Berlin, Australia/Sydney'],
    ['Rationale: Use contrasts. TOKEN=[redacted]'],
    ['Version | Time zone | Pass | Fail | Inconclusive'],
  ]);
  expect(out).toHaveBeenCalledWith(
    'Exposed in: Europe/Berlin, Australia/Sydney',
  );
  const tests = execute.mock.calls.filter(
    ([tool, cmd]) => tool === 'docker' && cmd[0] === 'run',
  );
  expect(tests).toHaveLength(18);
  expect(tests.filter(([, cmd]) => cmd.includes('TZ=UTC'))).toHaveLength(6);
  expect(tests.some(([, cmd]) => cmd.includes('TZ=America/New_York'))).toBe(
    false,
  );
  const id = started.mock.calls[0]?.[0];
  const db = new DatabaseSync(join(root, '.local', 'experiments.sqlite'), {
    readOnly: true,
  });
  try {
    const row = db
      .prepare('SELECT * FROM replay_investigator_attempts WHERE replay_id = ?')
      .get(id);
    expect(row).toMatchObject({
      prompt_version: expect.any(String),
      session_id: tirionResult.session_id,
      duration_ms: expect.any(Number),
      input_tokens: 410,
      output_tokens: 75,
      raw_final_text: expect.stringContaining('TOKEN=[redacted]'),
    });
    expect(row?.raw_final_text).not.toContain('synthetic');
  } finally {
    db.close();
  }
});

it('dedupes an AI-selected UTC alias, retains the chosen zones, and can read a completed run', async () => {
  const final = { ...decision, timeZones: ['Etc/UTC', decision.timeZones[0]!] };
  const spawn = launch(final);
  const execute = vi.fn(mockReplay());
  const started = vi.fn();
  const first = await localTirionReplay(root, home, execute, started);
  expect(first.summary).toMatchObject({
    decision: final,
    target: { zones: ['UTC', 'Europe/Berlin'] },
    reproduced: true,
  });
  const id: string = started.mock.calls[0]?.[0];
  execute.mockClear();
  const run = vi.fn((command) =>
    localTirionReplay(root, home, execute, started, command.resumeId),
  );
  expect(
    await replayCli([...args, '--resume', id], run, vi.fn(), vi.fn(), []),
  ).toBe(0);
  expect(run).toHaveBeenCalledWith({ investigator: true, resumeId: id });
  expect(spawn).toHaveBeenCalledOnce();
  expect(execute).not.toHaveBeenCalled();
});

it('stops inconclusively before Docker when both responses are invalid', async () => {
  const spawn = launch({ ...decision, timeZones: ['not/a-zone', 'UTC'] });
  const execute = vi.fn(mockReplay());
  const out = vi.fn();
  expect(
    await replayCli(
      args,
      () => localTirionReplay(root, home, execute, vi.fn()),
      out,
      vi.fn(),
      [],
    ),
  ).toBe(1);
  expect(out).toHaveBeenCalledWith(
    expect.stringMatching(/^Investigator inconclusive:/),
  );
  expect(out).not.toHaveBeenCalledWith(expect.stringMatching(/^Version/));
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(execute.mock.calls.some(([tool]) => tool === 'docker')).toBe(false);
});

it('resumes an interrupted workflow with a checkpointed decision without launching Tirion again', async () => {
  const child = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      'tests/fixtures/interrupt-tirion-replay.ts',
      root,
      home,
    ],
    {
      encoding: 'utf8',
      timeout: 12_000,
      env: { PATH: process.env.PATH, OMEGA_TELEMETRY: '0' },
    },
  );
  expect(child.signal, child.stderr).toBe('SIGKILL');
  const id = readFileSync(join(root, 'replay-id'), 'utf8');
  const checkpoints = await SqliteWorkflowRunStore.open(
    join(root, '.local', 'tirion-replay', id, 'checkpoints.sqlite'),
  );
  try {
    const [latest] = await checkpoints.listByThread(id, { limit: 1 });
    expect(latest?.metadata?.workflowCheckpointRunning).toBeTruthy();
    expect(latest?.run.steps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nodeId: 'investigator',
          status: 'succeeded',
        }),
        expect.objectContaining({ nodeId: 'decision', status: 'succeeded' }),
      ]),
    );
  } finally {
    checkpoints.close();
  }
  const spawn = vi
    .spyOn(LocalSandbox.prototype, 'run')
    .mockRejectedValue(new Error('Tirion must not run during resume'));
  const result = await localTirionReplay(root, home, mockReplay(), vi.fn(), id);
  expect(result.summary).toMatchObject({ reproduced: true, decision });
  expect(spawn).not.toHaveBeenCalled();
}, 20_000);

it('requires repeatable AI-zone failures and passing UTC and fixed controls', async () => {
  launch();
  const { summary } = await localTirionReplay(
    root,
    home,
    mockReplay(),
    vi.fn(),
  );
  expect(summary.status).toBe('accepted');
  if (summary.status !== 'accepted') return;
  const { target, runs } = summary;
  const verdict = (
    change: (run: ReplayRun) => ReplayRun,
    zones = decision.timeZones,
  ) => summarize(target, runs.map(change), zones);
  expect(verdict((run) => run).exposedZones).toEqual(decision.timeZones);
  expect(verdict((run) => run, ['Asia/Tokyo']).reproduced).toBe(false);
  expect(
    verdict((run) =>
      run.tz === 'Europe/Berlin' && run.version === 'buggy' && run.repeat === 1
        ? { ...run, outcome: 'pass' }
        : run,
    ).exposedZones,
  ).toEqual(['Australia/Sydney']);
  for (const [version, zone] of [
    ['buggy', 'UTC'],
    ['fixed', 'Australia/Sydney'],
  ]) {
    expect(
      verdict((run) =>
        run.version === version && run.tz === zone && run.repeat === 1
          ? { ...run, outcome: 'fail' }
          : run,
      ).reproduced,
    ).toBe(false);
  }
});
