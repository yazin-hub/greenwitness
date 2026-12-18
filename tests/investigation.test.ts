import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runInvestigation } from '../src/runner/investigation.js';
import { runBaseline, type Baseline } from '../src/runner/baseline.js';
import { ExperimentStore } from '../src/storage/experiment-store.js';

const fixtureSource = 'src/fixture.ts';
const reportText = (hits: number) =>
  `SF:${fixtureSource}\nDA:1,${hits}\nLF:1\nLH:${hits}\nend_of_record\n`;
let root: string;
let directory: string;

beforeEach(() => {
  root = realpathSync(
    mkdtempSync(join(tmpdir(), 'greenwitness-investigation-')),
  );
  directory = join(root, '.local', 'investigation');
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, fixtureSource), 'export const fixture = 1;\n');
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'greenwitness',
      packageManager: 'npm@11.7.0',
      scripts: { test: 'vitest run', 'test:coverage': 'vitest run --coverage' },
      devDependencies: { vitest: '4.1.12' },
    }),
  );
  writeFileSync(join(root, '.gitignore'), '.local/\n');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: root,
      stdio: 'pipe',
      env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
    });
  git('init');
  git('add', '--', fixtureSource, 'package.json', '.gitignore');
  git(
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'user.name=Test',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-m',
    'Fixture input',
  );
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function baseline(text?: string, passed = true): Baseline {
  const reportPath = join(directory, 'fixture-lcov.info');
  if (text !== undefined) writeFileSync(reportPath, text);
  return {
    status: passed ? 'passed' : 'failed',
    exitCode: passed ? 0 : 1,
    signal: null,
    diagnostics: ['Fixture baseline'],
    reportPath,
  };
}

function experimentCount() {
  const db = new DatabaseSync(join(directory, '..', 'experiments.sqlite'), {
    readOnly: true,
  });
  try {
    return db.prepare('SELECT count(*) AS total FROM experiments').get()?.total;
  } finally {
    db.close();
  }
}

describe('native Omega investigation', () => {
  it.each([
    ['candidates', reportText(0), true],
    ['complete', reportText(1), true],
    ['baseline-failed', reportText(1), false],
    ['inconclusive', undefined, true],
    ['inconclusive', 'broken LCOV', true],
  ] as const)(
    'takes the %s branch and persists exactly one result',
    async (outcome, text, passed) => {
      const verify = vi.fn(() => baseline(text, passed));
      const options = { root, directory, baseline: verify };
      const result = await runInvestigation(options, { mode: 'start' });
      expect(result.outcome).toBe(outcome);
      expect(result.completedStages).toContain(outcome);
      expect(result.workflowRunId).toEqual(expect.any(String));
      expect(result.candidates).toHaveLength(outcome === 'candidates' ? 1 : 0);
      if (outcome === 'baseline-failed' || outcome === 'inconclusive')
        expect(result.coverage).toBeNull();
      const status = await runInvestigation(options, {
        mode: 'status',
        id: String(result.workflowRunId),
      });
      expect(status.checkpoint).toMatchObject({
        status: 'succeeded',
        phase: 'finished',
      });
      expect(status.report).toEqual(result);
      expect(
        await runInvestigation(options, {
          mode: 'resume',
          id: String(result.workflowRunId),
        }),
      ).toEqual(result);
      expect(verify).toHaveBeenCalledTimes(1);
      const experiments = new ExperimentStore(
        join(directory, '..', 'experiments.sqlite'),
      );
      try {
        expect(
          experiments
            .investigations()
            .complete(String(result.experimentId), { outcome: 'retry' }),
        ).toEqual(result);
      } finally {
        experiments.close();
      }
      expect(experimentCount()).toBe(1);
    },
  );

  it('does not mistake root coverage for a fresh report when the subprocess fails', async () => {
    mkdirSync(join(root, 'coverage'));
    mkdirSync(directory, { recursive: true });
    const stale = join(root, 'coverage', 'lcov.info');
    writeFileSync(stale, reportText(1));
    // The fixture has no node_modules, so the fixed npm script cannot launch Vitest.
    const result = await runBaseline(root, directory);
    expect(result).toMatchObject({ status: 'failed', exitCode: 127 });
    expect(result.reportPath).not.toBe(stale);
    expect(existsSync(result.reportPath)).toBe(false);
    expect(existsSync(stale)).toBe(true);
  }, 15_000);

  it('rejects a concurrent investigation without executing the baseline', async () => {
    mkdirSync(directory, { recursive: true });
    const lock = new DatabaseSync(join(directory, 'execution-lock.sqlite'));
    try {
      lock.exec('BEGIN IMMEDIATE');
      const verify = vi.fn();
      await expect(
        runInvestigation(
          { root, directory, baseline: verify },
          { mode: 'start' },
        ),
      ).rejects.toThrow('execution lock');
      expect(verify).not.toHaveBeenCalled();
    } finally {
      lock.close();
    }
  });

  it('resumes a SIGKILL-interrupted run from a native SQLite checkpoint, refusing changed inputs first', async () => {
    const child = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'tests/fixtures/interrupt-investigation.ts', root],
      {
        env: { PATH: process.env.PATH, OMEGA_TELEMETRY: '0' },
        timeout: 12_000,
        encoding: 'utf8',
      },
    );
    expect(child.signal, child.stderr).toBe('SIGKILL');
    expect(existsSync(join(root, 'baseline-entered'))).toBe(true);
    const db = new DatabaseSync(join(directory, '..', 'experiments.sqlite'), {
      readOnly: true,
    });
    let runId: string;
    try {
      runId = String(
        db.prepare('SELECT omegaRunId FROM investigations').get()?.omegaRunId,
      );
    } finally {
      db.close();
    }
    const verify = vi.fn(() => baseline(reportText(0)));
    const options = { root, directory, baseline: verify };
    const interrupted = await runInvestigation(options, {
      mode: 'status',
      id: runId,
    });
    expect(interrupted.checkpoint).toMatchObject({
      status: 'interrupted-or-running',
      phase: 'after_superstep',
      steps: [{ nodeId: 'inspect', status: 'succeeded' }],
    });
    expect(experimentCount()).toBe(0);
    writeFileSync(join(root, fixtureSource), 'export const fixture = 2;\n');
    await expect(
      runInvestigation(options, { mode: 'resume', id: runId }),
    ).rejects.toThrow('Unsafe resume');
    expect(verify).not.toHaveBeenCalled();
    writeFileSync(join(root, fixtureSource), 'export const fixture = 1;\n');
    const resumed = await runInvestigation(options, {
      mode: 'resume',
      id: runId,
    });
    expect(resumed).toMatchObject({
      workflowRunId: runId,
      outcome: 'candidates',
    });
    const finished = await runInvestigation(options, {
      mode: 'status',
      id: runId,
    });
    const steps = (finished.checkpoint as { steps: { nodeId: string }[] })
      .steps;
    expect(steps.filter(({ nodeId }) => nodeId === 'inspect')).toHaveLength(1);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(experimentCount()).toBe(1);
  }, 20_000);
});
