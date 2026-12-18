import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Baseline } from './baseline.js';
import { restrictedEnvironment } from './repository.js';

type Receipt = Omit<Baseline, 'reportPath'>;

function verify(directory: string): Promise<Receipt> {
  return new Promise((resolve) => {
    const child = spawn(
      'npm',
      [
        'run',
        'test:coverage',
        '--',
        '--coverage.reportsDirectory',
        join(directory, 'coverage'),
      ],
      {
        detached: true,
        shell: false,
        env: {
          ...restrictedEnvironment(),
          HOME: directory,
          GREENWITNESS_BASELINE: '1',
          NO_COLOR: '1',
          npm_config_cache: join(directory, 'npm-cache'),
          npm_config_userconfig: join(directory, 'empty-user.npmrc'),
          npm_config_globalconfig: join(directory, 'empty-global.npmrc'),
          npm_config_offline: 'true',
          npm_config_ignore_scripts: 'true',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let failure: string | undefined;
    let stdout = '';
    let bytes = 0;
    const stopGroup = () => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* The group has already exited. */
        }
      }
    };
    const cancel = () => {
      failure = 'Baseline supervisor was cancelled.';
      stopGroup();
    };
    process.once('SIGTERM', cancel);
    const timer = setTimeout(() => {
      failure = 'Baseline exceeded its timeout.';
      stopGroup();
    }, 120_000);
    const collect = (chunk: Buffer, keep: boolean) => {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) {
        failure = 'Baseline exceeded its output limit.';
        stopGroup();
      } else if (keep) stdout += chunk.toString('utf8');
    };
    child.stdout.on('data', (chunk: Buffer) => collect(chunk, true));
    child.stderr.on('data', (chunk: Buffer) => collect(chunk, false));
    child.on('error', () => {
      failure = 'Could not launch the baseline subprocess.';
    });
    child.on('exit', stopGroup);
    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      process.off('SIGTERM', cancel);
      // Retain counts, never arbitrary stdout/stderr, stack traces, or assertion values.
      const diagnostics = stdout
        .split(/\r?\n/)
        .map((line) => line.trim().replace(/\s+/g, ' '))
        .filter((line) =>
          /^(?:Test Files|Tests) (?:(?:\d+ (?:passed|failed|skipped|todo) ?)+)\(\d+\)$/.test(
            line,
          ),
        )
        .slice(-2);
      if (failure) diagnostics.push(failure);
      if (signal) diagnostics.push(`Baseline terminated by ${signal}.`);
      const passed = !failure && signal === null && exitCode === 0;
      if (!passed && diagnostics.length === 0)
        diagnostics.push(
          'Baseline failed without an allowlisted test summary.',
        );
      resolve({
        status: passed ? 'passed' : 'failed',
        exitCode,
        signal,
        diagnostics,
      });
    });
  });
}

const directory = process.argv[2];
if (!directory || process.env.GREENWITNESS_BASELINE !== '1')
  throw new Error('Expected an investigation baseline supervisor invocation.');
const lock = new DatabaseSync(join(dirname(directory), 'baseline-lock.sqlite'));
try {
  let acquired = false;
  try {
    lock.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
    acquired = true;
  } catch {
    /* Another supervisor may still be finishing after an interruption. */
  }
  const receipt: Receipt = acquired
    ? await verify(directory)
    : {
        status: 'failed',
        exitCode: null,
        signal: null,
        diagnostics: [
          'Another baseline supervisor holds the lock, or the lock database is unavailable.',
        ],
      };
  console.log(JSON.stringify(receipt));
} finally {
  lock.close();
}
