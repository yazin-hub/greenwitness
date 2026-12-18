import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { investigate, runInvestigation } from '../src/runner/investigation.js';
import { inspectRepository } from '../src/runner/repository.js';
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
    // The fixture has no node_modules: preserve command-not-found status without spawning.
    const result = await runBaseline(root, directory);
    expect(result).toMatchObject({ status: 'failed', exitCode: 127 });
    expect(result.diagnostics).toEqual([
      'Local Vitest entry point is missing; baseline subprocess was not started.',
    ]);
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

  it('reconciles the Omega identity after SIGKILL before the first durable checkpoint', async () => {
    const child = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        'tests/fixtures/interrupt-investigation.ts',
        root,
        'before-checkpoint',
      ],
      {
        env: { PATH: process.env.PATH, OMEGA_TELEMETRY: '0' },
        timeout: 12_000,
        encoding: 'utf8',
      },
    );
    expect(child.signal, child.stderr).toBe('SIGKILL');
    expect(existsSync(join(root, 'baseline-entered'))).toBe(false);
    const store = new ExperimentStore(
      join(directory, '..', 'experiments.sqlite'),
    );
    let identity: { runId: string; omegaRunId: string };
    try {
      const db = new DatabaseSync(join(directory, '..', 'experiments.sqlite'), {
        readOnly: true,
      });
      try {
        identity = db
          .prepare('SELECT runId, omegaRunId FROM investigations')
          .get() as typeof identity;
      } finally {
        db.close();
      }
      expect(store.investigations().get(identity.runId)?.omegaRunId).toBe(
        identity.omegaRunId,
      );
    } finally {
      store.close();
    }
    const verify = vi.fn(() => baseline(reportText(1)));
    const options = { root, directory, baseline: verify };
    expect(
      await runInvestigation(options, { mode: 'status', id: identity.runId }),
    ).toMatchObject({ checkpoint: null, report: null });
    expect(experimentCount()).toBe(0);
    const report = await runInvestigation(options, {
      mode: 'resume',
      id: identity.omegaRunId,
    });
    expect(report).toMatchObject({
      experimentId: identity.runId,
      runId: identity.runId,
      workflowRunId: expect.any(String),
      outcome: 'complete',
    });
    expect(report.workflowRunId).not.toBe(identity.omegaRunId);
    const actualId = String(report.workflowRunId);
    expect(
      await runInvestigation(options, { mode: 'status', id: actualId }),
    ).toMatchObject({
      omegaRunId: actualId,
      report,
      checkpoint: { status: 'succeeded' },
    });
    expect(
      await runInvestigation(options, { mode: 'resume', id: identity.runId }),
    ).toEqual(report);
    expect(verify).toHaveBeenCalledOnce();
    expect(experimentCount()).toBe(1);
  }, 20_000);

  it('treats otherwise valid but incomplete LCOV as inconclusive', async () => {
    writeFileSync(
      join(root, 'src', 'unmeasured.ts'),
      'export const unmeasured = 2;',
    );
    const report = await runInvestigation(
      { root, directory, baseline: () => baseline(reportText(1)) },
      { mode: 'start' },
    );
    expect(report).toMatchObject({
      outcome: 'inconclusive',
      coverage: { missing: ['src/unmeasured.ts'] },
      candidates: [],
    });
  });

  it('rejects recursive public execution and unknown investigation IDs', async () => {
    const verify = vi.fn();
    const options = { root, directory, baseline: verify };
    await expect(investigate(options, { mode: 'start' })).rejects.toThrow(
      'test subprocess',
    );
    await expect(
      runInvestigation(options, { mode: 'status', id: 'unknown' }),
    ).rejects.toThrow('Unknown investigation run ID');
    expect(verify).not.toHaveBeenCalled();
  });

  it('rejects changed inputs before evidence can be persisted', async () => {
    const result = () =>
      runInvestigation(
        {
          root,
          directory,
          baseline() {
            writeFileSync(
              join(root, fixtureSource),
              'export const fixture = 2;',
            );
            return baseline(reportText(1));
          },
        },
        { mode: 'start' },
      );
    await expect(result()).rejects.toThrow(
      'Repository inputs changed during investigation',
    );
    expect(experimentCount()).toBe(0);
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

describe('repository inspection policy', () => {
  it('rejects a Git failure, a non-root working directory and a project npm config', () => {
    mkdirSync(join(root, 'src', 'nested'));
    expect(() => inspectRepository(join(root, 'absent'))).toThrow(
      'Could not inspect',
    );
    expect(() => inspectRepository(join(root, 'src', 'nested'))).toThrow(
      'repository root',
    );
    writeFileSync(join(root, '.npmrc'), 'ignore-scripts=false');
    expect(() => inspectRepository(root)).toThrow('project .npmrc');
  });

  it('rejects a non-regular input and a modified coverage script', () => {
    const link = join(root, 'src', 'linked.ts');
    symlinkSync(fixtureSource.split('/')[1]!, link);
    expect(() => inspectRepository(root)).toThrow('regular files');
    rmSync(link);
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'greenwitness',
        packageManager: 'npm@11.7.0',
        scripts: { test: 'vitest run', 'test:coverage': 'vitest run' },
        devDependencies: { vitest: '4' },
      }),
    );
    expect(() => inspectRepository(root)).toThrow('vitest run --coverage');
  });

  it('preserves UTF-16 ordering, ignores dotenv inputs and fingerprints deletion', () => {
    for (const file of ['a 2.ts', 'a 10.ts', 'Z.ts', 'é.ts'])
      writeFileSync(join(root, 'src', file), 'export {};');
    const inspected = inspectRepository(root);
    expect(inspected.sources).toEqual([
      'src/Z.ts',
      'src/a 10.ts',
      'src/a 2.ts',
      fixtureSource,
      'src/é.ts',
    ]);
    writeFileSync(
      join(root, 'src', '.env.synthetic'),
      'TEST_PLACEHOLDER=synthetic',
    );
    expect(inspectRepository(root).fingerprint).toBe(inspected.fingerprint);
    rmSync(join(root, fixtureSource));
    expect(inspectRepository(root)).toMatchObject({
      dirtyInputs: true,
      sources: inspected.sources.filter((path) => path !== fixtureSource),
    });
    expect(inspectRepository(root).fingerprint).not.toBe(inspected.fingerprint);
  });
});
