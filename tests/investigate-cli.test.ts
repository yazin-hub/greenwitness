import { EventEmitter } from 'node:events';
import type { JsonObject } from '@future-agi/omega-core';
import { expect, it, vi } from 'vitest';
import {
  runInvestigationCli,
  startInvestigationCli,
} from '../src/runner/investigate.js';

function cli(result: JsonObject) {
  return { run: vi.fn(async () => result), stdout: vi.fn(), stderr: vi.fn() };
}

it.each([
  [['--typo', 'id']],
  [['--resume']],
  [['--status', ' ']],
  [['--resume', 'id', 'extra']],
])(
  'rejects invalid arguments %j without running an investigation',
  async (args) => {
    const io = cli({});
    expect(await runInvestigationCli(args, io)).toBe(1);
    expect(io.run).not.toHaveBeenCalled();
    expect(io.stdout).not.toHaveBeenCalled();
    expect(io.stderr).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('Usage:'),
    );
  },
);

it.each([
  [[], { mode: 'start' }],
  [['--resume', 'abc'], { mode: 'resume', id: 'abc' }],
])(
  'renders human diagnostics separately from JSON for %j',
  async (args, command) => {
    const result = {
      outcome: 'candidates',
      reason: 'test lead',
      coverage: { covered: 2, lines: 3 },
      candidates: [
        null,
        1,
        [],
        { file: 'src/other.ts' },
        { file: 'src/a.ts', uncovered: [7] },
      ],
    };
    const io = cli(result);
    expect(await runInvestigationCli(args, io)).toBe(0);
    expect(io.run).toHaveBeenCalledExactlyOnceWith(command);
    expect(io.stderr.mock.calls).toEqual([
      ['candidates: test lead'],
      ['Lines covered: 2/3'],
      ['  src/a.ts: 1 uncovered lines'],
    ]);
    expect(io.stdout).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify(result, null, 2),
    );
  },
);

it.each(['SIGINT', 'SIGTERM'])(
  'forwards %s to the running baseline and removes its handlers',
  async (event) => {
    const result = { outcome: 'baseline-failed', reason: 'cancelled' };
    const output = cli(result);
    const signals = new EventEmitter();
    const status = await startInvestigationCli(
      [],
      output,
      signals,
      async (options, command) => {
        expect(command).toEqual({ mode: 'start' });
        expect(options.directory).toMatch(/\.local\/investigation$/);
        expect(options.signal?.aborted).toBe(false);
        options.onStart?.('stable-id');
        expect(signals.emit(event)).toBe(true);
        expect(options.signal?.aborted).toBe(true);
        return result;
      },
    );
    expect(status).toBe(1);
    expect(output.stderr.mock.calls).toEqual([
      ['GreenWitness investigation: stable-id'],
      ['baseline-failed: cancelled'],
    ]);
    expect(signals.listenerCount('SIGINT')).toBe(0);
    expect(signals.listenerCount('SIGTERM')).toBe(0);
  },
);

it('reports status as JSON without interpreting the earlier outcome as a CLI failure', async () => {
  const result = {
    outcome: 'baseline-failed',
    checkpoint: { status: 'succeeded' },
  };
  const io = cli(result);
  expect(await runInvestigationCli(['--status', 'abc'], io)).toBe(0);
  expect(io.run).toHaveBeenCalledExactlyOnceWith({ mode: 'status', id: 'abc' });
  expect(io.stderr).not.toHaveBeenCalled();
  expect(io.stdout).toHaveBeenCalledExactlyOnceWith(
    JSON.stringify(result, null, 2),
  );
});

it.each(['baseline-failed', 'inconclusive'])(
  'returns nonzero and emits the persisted %s report',
  async (outcome) => {
    const result = { outcome, reason: 'fixture', coverage: null };
    const io = cli(result);
    expect(await runInvestigationCli([], io)).toBe(1);
    expect(io.stderr).toHaveBeenCalledExactlyOnceWith(`${outcome}: fixture`);
    expect(io.stdout).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify(result, null, 2),
    );
  },
);

it.each([
  [new Error('Unknown investigation run ID.'), 'Unknown investigation run ID.'],
  [{}, 'Investigation failed.'],
])(
  'normalizes errors without emitting an invalid report',
  async (error, message) => {
    const io = cli({});
    io.run.mockRejectedValue(error);
    expect(await runInvestigationCli(['--status', 'missing'], io)).toBe(1);
    expect(io.stderr).toHaveBeenCalledExactlyOnceWith(
      `GreenWitness: ${message}`,
    );
    expect(io.stdout).not.toHaveBeenCalled();
  },
);
