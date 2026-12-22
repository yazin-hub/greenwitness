import { fork, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { nightCli } from '../src/night/cli.js';
import { command } from '../src/night/containers.js';
import { startWorker } from '../src/night/supervisor.js';
import { NightStore } from '../src/storage/night-store.js';

vi.mock('node:child_process', () => ({ fork: vi.fn(), spawn: vi.fn() }));
vi.mock('../src/runner/toolchain.js', () => ({
  gitExecutable: () => '/mock/git',
  dockerExecutable: () => '/mock/docker',
  restrictedEnvironment: () => ({ PATH: '/usr/bin:/bin' }),
}));

it('launches and reports a night through the public CLI with a mocked worker', async () => {
  const root = mkdtempSync(
    join(realpathSync(tmpdir()), 'greenwitness-night-cli-'),
  );
  const write = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation(() => true);
  const config = join(root, 'config.json');
  writeFileSync(config, '{}');
  vi.stubEnv('HOME', root);
  let id = '';
  vi.mocked(fork).mockImplementation((_script, args) => {
    id = args?.[1] ?? '';
    const child = new EventEmitter() as ReturnType<typeof fork>;
    queueMicrotask(() => {
      const store = new NightStore(join(root, '.local', 'experiments.sqlite'));
      try {
        store.terminal(id, 'completed');
      } finally {
        store.close();
      }
      child.emit('exit', 0, null);
    });
    return child;
  });
  try {
    expect(await nightCli(['--config', config], root)).toBe(0);
    expect(fork).toHaveBeenCalledWith(
      expect.stringMatching(/cli\.ts$/u),
      ['--worker', id],
      expect.objectContaining({
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      }),
    );
    expect(write).toHaveBeenCalledWith(`Night ID: ${id}\n`);
    expect(await nightCli(['--resume', id], root)).toBe(0);
    expect(fork).toHaveBeenCalledOnce();
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    write.mockRestore();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

it('forwards an intentional stop to the worker and does not restart it here', async () => {
  const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
  vi.mocked(fork).mockReturnValueOnce(
    child as unknown as ReturnType<typeof fork>,
  );
  const abort = new AbortController();
  const waiting = startWorker('mock.ts')('night', abort.signal);
  abort.abort();
  child.emit('exit', null, 'SIGTERM');
  await expect(waiting).resolves.toEqual({ code: null, signal: 'SIGTERM' });
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
});

it('runs trusted argv directly with a scrubbed subprocess environment', async () => {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  vi.mocked(spawn).mockReturnValueOnce(
    child as unknown as ReturnType<typeof spawn>,
  );
  const waiting = command('docker', ['info'], 1000);
  child.stdout.write('server ok');
  child.stderr.write('never exported');
  child.emit('exit', 0, null);
  child.emit('close', 0, null);
  await expect(waiting).resolves.toMatchObject({
    stdout: 'server ok',
    exitCode: 0,
  });
  expect(spawn).toHaveBeenCalledWith(
    '/mock/docker',
    ['info'],
    expect.objectContaining({
      detached: true,
      env: expect.objectContaining({ PATH: '/usr/bin:/bin' }),
    }),
  );
});
