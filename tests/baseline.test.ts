import { spawnSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  observeChild,
  runBaselineWorker,
} from '../src/runner/baseline-process.js';
import { openStateLock, stateRoot } from '../src/runner/baseline-state.js';
import { runBaseline, supervisorReceipt } from '../src/runner/baseline.js';

class ControlledChild extends EventEmitter {
  pid = 42;
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill = vi.fn();
  unref = vi.fn();
  asChild() {
    return this as unknown as ChildProcess;
  }
}

const passed = { status: 'passed', exitCode: 0, signal: null, diagnostics: [] };
const receipt = JSON.stringify(passed);

function policy(signal?: AbortSignal) {
  return {
    label: 'Fixture',
    deadlineMs: 80,
    killGraceMs: 20,
    outputLimit: 128,
    signal,
    hardKill: vi.fn(),
  };
}

afterEach(() => vi.useRealTimers());

describe('baseline process supervision', () => {
  it.each(['timeout', 'output limit', 'cancelled'])(
    'latches %s even if a successful receipt arrives later',
    async (reason) => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const child = new ControlledChild();
      const rules = policy(controller.signal);
      const result = observeChild(() => child.asChild(), rules);
      if (reason === 'timeout') await vi.advanceTimersByTimeAsync(80);
      else if (reason === 'output limit') {
        child.stderr.write('é'.repeat(64));
        child.stdout.write('!');
      } else controller.abort();
      child.stdout.write(receipt);
      child.emit('exit', null, 'SIGKILL');
      child.emit('close', null, 'SIGKILL');
      const observed = await result;
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
      expect(rules.hardKill).not.toHaveBeenCalled();
      expect(observed.stdout).toBe('');
      expect(supervisorReceipt({ ...observed, stdout: receipt })).toMatchObject(
        {
          status: 'failed',
          diagnostics: [expect.stringContaining(reason)],
        },
      );
    },
  );

  it('keeps a bounded, ordered stdout/stderr tail even if the output limit is hit', async () => {
    const child = new ControlledChild();
    const result = observeChild(() => child.asChild(), {
      ...policy(),
      captureTail: true,
    });
    child.stdout.write('first\n');
    child.stderr.write(`${'x'.repeat(65536)}\nEACCES\n`);
    child.emit('close', 1, null);
    const observed = await result;
    expect(observed.stdout).toBe('first\n');
    expect(observed.failure).toContain('output limit');
    expect(observed.outputTail).toHaveLength(65536);
    expect(observed.outputTail?.endsWith('\nEACCES\n')).toBe(true);

    const ordered = new ControlledChild();
    const both = observeChild(() => ordered.asChild(), {
      ...policy(),
      captureTail: true,
    });
    ordered.stdout.write('out\n');
    ordered.stderr.write('err\n');
    ordered.stdout.write('end');
    ordered.emit('close', 0, null);
    await expect(both).resolves.toMatchObject({ outputTail: 'out\nerr\nend' });
  });

  it('escalates against the owned child and bounds waiting for pipe closure', async () => {
    vi.useFakeTimers();
    const child = new ControlledChild();
    const rules = policy();
    rules.hardKill.mockImplementation(() => {
      throw new Error('signal failed');
    });
    const result = observeChild(() => child.asChild(), rules);
    await vi.advanceTimersByTimeAsync(100);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(rules.hardKill).toHaveBeenCalledExactlyOnceWith(child, false);
    await vi.advanceTimersByTimeAsync(20);
    expect(await result).toMatchObject({
      failure: 'Fixture exceeded its timeout.',
    });
    expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true);
    expect(child.unref).toHaveBeenCalledOnce();
  });

  it('does not launch on pre-cancellation and handles synchronous and asynchronous launch errors', async () => {
    const launch = vi.fn(() => {
      throw new Error('private detail');
    });
    await expect(
      observeChild(launch, policy(AbortSignal.abort())),
    ).resolves.toMatchObject({ failure: 'Fixture was cancelled.' });
    expect(launch).not.toHaveBeenCalled();
    await expect(observeChild(launch, policy())).resolves.toMatchObject({
      failure: 'Could not launch Fixture.',
    });
    const child = new ControlledChild();
    const result = observeChild(() => child.asChild(), policy());
    child.emit('error', new Error('private detail'));
    child.emit('close', -2, null);
    expect(await result).toMatchObject({
      failure: 'Could not launch Fixture.',
    });
  });

  it('accepts only a valid and consistent receipt from the worker shutdown protocol', async () => {
    const child = new ControlledChild();
    const result = observeChild(() => child.asChild(), policy());
    child.stdout.write(receipt.slice(0, 12));
    child.stdout.write(receipt.slice(12));
    child.emit('close', null, 'SIGKILL');
    const observed = await result;
    expect(supervisorReceipt(observed)).toEqual(passed);
    for (const invalid of [
      '{',
      JSON.stringify({ ...passed, exitCode: 1 }),
      JSON.stringify({ ...passed, signal: 'SIGTERM' }),
      JSON.stringify({ status: 'passed' }),
    ]) {
      expect(supervisorReceipt({ ...observed, stdout: invalid })).toMatchObject(
        {
          status: 'failed',
          diagnostics: [expect.stringContaining('valid receipt')],
        },
      );
    }
    expect(
      supervisorReceipt({ ...observed, exitCode: 0, signal: null }).status,
    ).toBe('failed');
  });
});

function fixture(run: (root: string, state: string) => Promise<void>) {
  return async () => {
    const root = mkdtempSync(
      join(realpathSync(tmpdir()), 'GreenWitness spaces '),
    );
    const state = join(root, 'state');
    try {
      mkdirSync(state, { mode: 0o700 });
      await run(root, state);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function setupVitest(root: string, script: string) {
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      scripts: {
        'test:coverage': 'vitest run --coverage',
        'pretest:coverage': 'exit 91',
        'posttest:coverage': 'exit 92',
      },
    }),
  );
  const directory = join(root, 'node_modules', 'vitest');
  mkdirSync(directory, { recursive: true });
  const entry = join(directory, 'vitest.mjs');
  // The entry is read by Node; it deliberately has no executable bit or .bin shim.
  writeFileSync(entry, script, { mode: 0o600 });
  return entry;
}

it(
  'runs the local Vitest entry through Node, preserving coverage arguments, spaces and sanitized counts',
  fixture(async (root, state) => {
    setupVitest(
      root,
      `
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [run, coverage, option, directory] = process.argv.slice(2);
assert.deepEqual([run, coverage, option], ['run', '--coverage', '--coverage.reportsDirectory']);
assert.equal(directory, join(process.env.HOME, 'coverage'));
mkdirSync(directory);
writeFileSync(join(directory, 'lcov.info'), 'fixture report');
console.log('private detail\\n Test Files  1 passed (1)\\nTests 2 passed (2)');
console.error('private stderr');
`,
    );
    const result = await runBaseline(relative(process.cwd(), root), state);
    expect(result).toMatchObject({
      ...passed,
      diagnostics: ['Test Files 1 passed (1)', 'Tests 2 passed (2)'],
    });
    expect(result.reportPath).toMatch(
      /GreenWitness spaces .*\/state\/baseline-\w+\/coverage\/lcov\.info$/,
    );
    expect(existsSync(result.reportPath)).toBe(true);
    const lock = openStateLock(state, 'baseline-lock.sqlite');
    try {
      expect(() => lock.exec('BEGIN IMMEDIATE')).not.toThrow();
    } finally {
      lock.close();
    }
  }),
  15_000,
);

it(
  'runs the baseline when the active Node comes from a mode-0777 hosted-style tool cache',
  fixture(async (root, state) => {
    setupVitest(
      root,
      `
import assert from 'node:assert/strict';
assert.equal(process.env.PATH, '/usr/bin:/bin');
console.log('Tests 1 passed (1)');
`,
    );
    const cache = join(root, 'hosted tool cache');
    const bin = join(cache, 'node', '26.15.0', 'x64', 'bin');
    mkdirSync(bin, { recursive: true });
    chmodSync(cache, 0o777);
    const node = join(bin, 'node');
    const runtime = realpathSync(process.execPath);
    copyFileSync(runtime, node, constants.COPYFILE_FICLONE);
    // Homebrew's executable links libnode relative to its own installation.
    const libraries = join(dirname(runtime), '..', 'lib');
    if (existsSync(libraries))
      symlinkSync(libraries, join(bin, '..', 'lib'), 'dir');
    const child = spawnSync(
      node,
      [
        '--import',
        'tsx',
        'tests/fixtures/baseline-hosted-tool-cache.ts',
        root,
        state,
      ],
      {
        env: { PATH: bin },
        encoding: 'utf8',
        timeout: 12_000,
      },
    );
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toMatchObject({
      node,
      result: { ...passed, diagnostics: ['Tests 1 passed (1)'] },
    });
  }),
  15_000,
);

it.each(['group-writable dependency directory', 'symlinked Vitest entry'])(
  'fails before spawning for a %s and reports only the trust diagnostic',
  (problem) =>
    fixture(async (root, state) => {
      const entry = setupVitest(root, 'console.log("unexpected execution");');
      if (problem === 'group-writable dependency directory')
        chmodSync(join(root, 'node_modules'), 0o775);
      else {
        const target = join(root, 'untrusted.mjs');
        writeFileSync(target, 'console.log("unexpected execution");');
        rmSync(entry);
        symlinkSync(target, entry);
      }
      const result = await runBaseline(root, state);
      expect(result).toMatchObject({
        status: 'failed',
        exitCode: null,
        signal: null,
        diagnostics: [
          'Local Vitest entry point failed trust validation; baseline subprocess was not started.',
        ],
      });
      expect(existsSync(result.reportPath)).toBe(false);
    })(),
  15_000,
);

it(
  'cancels an active baseline and releases its lock after cleaning up the subprocess group',
  fixture(async (root, state) => {
    const ready = join(root, 'ready');
    setupVitest(
      root,
      `import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => {});
writeFileSync(${JSON.stringify(ready)}, 'ready');
setInterval(() => {}, 1000);
`,
    );
    const controller = new AbortController();
    const pending = runBaseline(root, state, controller.signal);
    try {
      await vi.waitFor(() => expect(existsSync(ready)).toBe(true), {
        timeout: 10_000,
      });
      const lock = openStateLock(state, 'baseline-lock.sqlite');
      try {
        expect(() => lock.exec('BEGIN IMMEDIATE')).toThrow();
        controller.abort();
        expect(await pending).toMatchObject({
          status: 'failed',
          diagnostics: [expect.stringContaining('cancelled')],
        });
        expect(() => lock.exec('BEGIN IMMEDIATE')).not.toThrow();
      } finally {
        lock.close();
      }
    } finally {
      controller.abort();
      await pending;
    }
  }),
  17_000,
);

it(
  'rejects invalid state and attempts and fails before opening a symlinked lock',
  fixture(async (root, state) => {
    mkdirSync(join(state, 'baseline-Valid1'));
    symlinkSync(state, join(root, 'alias'));
    symlinkSync(root, join(state, 'baseline-Linked'));
    expect(() => stateRoot(join(root, 'alias', 'child'), true)).toThrow(
      'Invalid investigation state directory',
    );
    expect(() => stateRoot(`${state}/../state`)).toThrow(
      'Invalid investigation state directory',
    );
    expect(() => stateRoot(join(root, 'missing'))).toThrow(
      'Invalid investigation state directory',
    );
    const publicDir = join(root, 'public');
    const nested = join(publicDir, 'state');
    mkdirSync(nested, { recursive: true, mode: 0o700 });
    chmodSync(publicDir, 0o777);
    expect(() => stateRoot(nested)).toThrow(
      'Invalid investigation state directory',
    );
    expect(() => stateRoot(join(publicDir, 'new-state'), true)).toThrow(
      'Invalid investigation state directory',
    );
    expect(existsSync(join(publicDir, 'new-state'))).toBe(false);
    const signal = new AbortController().signal;
    const publish = vi.fn();
    for (const attempt of [
      '../outside',
      '/elsewhere/baseline-Valid1',
      'baseline-Linked',
    ]) {
      await expect(
        runBaselineWorker(state, { root, attempt }, signal, vi.fn(), publish),
      ).rejects.toThrow('directory');
    }
    symlinkSync(
      join(root, 'outside.sqlite'),
      join(state, 'baseline-lock.sqlite'),
    );
    await expect(
      runBaselineWorker(
        state,
        { root, attempt: 'baseline-Valid1' },
        signal,
        vi.fn(),
        publish,
      ),
    ).rejects.toThrow('Invalid investigation lock file');
    expect(publish).not.toHaveBeenCalled();
  }),
);

it(
  'reports lock contention without running Vitest or releasing the existing writer',
  fixture(async (root, state) => {
    mkdirSync(join(state, 'baseline-Valid1'));
    const lock = openStateLock(state, 'baseline-lock.sqlite');
    const publish = vi.fn();
    try {
      lock.exec('BEGIN IMMEDIATE');
      await runBaselineWorker(
        state,
        { root, attempt: 'baseline-Valid1' },
        new AbortController().signal,
        vi.fn(),
        publish,
      );
      expect(publish).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          status: 'failed',
          diagnostics: [expect.stringContaining('holds the lock')],
        }),
      );
      expect(() => lock.exec('ROLLBACK')).not.toThrow();
    } finally {
      lock.close();
    }
  }),
);

it(
  'publishes a nonzero subprocess result before releasing the worker lock',
  fixture(async (root, state) => {
    setupVitest(
      root,
      'console.log("unexpected detail");\nprocess.exitCode = 9;',
    );
    mkdirSync(join(state, 'baseline-Valid1'));
    const other = openStateLock(state, 'baseline-lock.sqlite');
    try {
      const publish = vi.fn<Parameters<typeof runBaselineWorker>[4]>(
        async (result) => {
          expect(result).toMatchObject({
            status: 'failed',
            exitCode: 9,
            diagnostics: [
              'Baseline failed without an allowlisted test summary.',
            ],
          });
          expect(() => other.exec('BEGIN IMMEDIATE')).toThrow();
        },
      );
      await runBaselineWorker(
        state,
        { root, attempt: 'baseline-Valid1' },
        new AbortController().signal,
        vi.fn(),
        publish,
      );
      expect(publish).toHaveBeenCalledOnce();
      expect(() => other.exec('BEGIN IMMEDIATE')).not.toThrow();
    } finally {
      other.close();
    }
  }),
  15_000,
);
