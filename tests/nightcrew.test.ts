import { LocalSandbox } from '@future-agi/omega-core';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { nightcrewCli } from '../src/runner/nightcrew-cli.js';
import {
  crewCommand,
  crewEnvironment,
  githubEnvironment,
  isolatedGitEnvironment,
  type CrewCommand,
} from '../src/runner/nightcrew-process.js';
import {
  allowedDiff,
  selectIssue,
  zones,
} from '../src/runner/nightcrew-steps.js';
import { runNightCrew } from '../src/runner/nightcrew-workflow.js';
import { mockResult, tirionResult } from './fixtures/tirion-replay.js';

const file = 'src/runner/replay.ts';
const base = 'a'.repeat(40);
const first = 'b'.repeat(40);
const second = 'c'.repeat(40);
const stamp = Date.UTC(2026, 0, 1);
const issue = {
  key: 'A',
  rule: 'typescript:S7737',
  component: `yazin-hub_greenwitness:${file}`,
  line: 5,
  message: 'Example message',
  severity: 'MINOR',
  status: 'OPEN',
  type: 'CODE_SMELL',
};
const diff = `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-before\n+after\n`;
const ok = (stdout = '') => ({ exitCode: 0, stdout });
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'greenwitness-nightcrew-'));
  vi.stubEnv('GH_TOKEN', 'ghp_very_fake_secret');
  vi.stubEnv('OMEGA_TELEMETRY', '0');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function harness(
  config: {
    gate?:
      'fail_once' | 'fail_twice' | 'timeout' | 'wrong_commit' | 'github_failed';
    zone?: 'fail_once' | 'zero_twice' | 'bad_json';
    stat?: string;
    empty?: 'first' | 'revision';
    envelope?: (home: string) => unknown;
    issues?: (typeof issue)[];
    beforePrResponse?: (directory: string) => Promise<void>;
    beforeUpdate?: (directory: string) => Promise<void>;
    timeout?: boolean;
    headChanged?: boolean;
    agentFailed?: boolean;
  } = {},
) {
  let clock = stamp;
  let head = base;
  let remote = '';
  let pr = false;
  let editCalls = 0;
  const agent = vi
    .spyOn(LocalSandbox.prototype, 'run')
    .mockImplementation(async (input) => {
      editCalls++;
      if (config.timeout) clock += 90 * 60_000;
      if (config.headChanged) head = 'd'.repeat(40);
      return mockResult(
        input,
        config.envelope?.(join(root, 'home')) ??
          (config.agentFailed
            ? { ...tirionResult, exit_code: 1 }
            : tirionResult),
      );
    });
  const command = vi.fn<CrewCommand>(async (program, args, options) => {
    if (program === 'git') {
      if (args.includes('clone')) mkdirSync(args.at(-1)!, { recursive: true });
      if (args.includes('rev-parse')) return ok(head);
      if (args.includes('diff'))
        return ok(
          (config.empty === 'first' && editCalls === 1) ||
            (config.empty === 'revision' && args.includes(first))
            ? ''
            : args.includes('--numstat')
              ? (config.stat ?? `1\t1\t${file}\0`)
              : diff,
        );
      if (args.includes('write-tree')) return ok('e'.repeat(40));
      if (args.includes('commit-tree'))
        return ok(editCalls === 1 ? first : second);
      if (args.includes('update-ref')) {
        await config.beforeUpdate?.(options.cwd);
        head = args.at(-2)!;
      }
      if (args.includes('ls-remote'))
        return ok(remote ? `${remote}\t${args.at(-1)}\n` : '');
      if (args.includes('push')) remote = args.at(-1)!.split(':')[0]!;
      return ok();
    }
    if (program === 'npm') {
      if (args[0] !== 'test') return ok();
      const failingZone = options.env.TZ === 'Asia/Kolkata';
      const fail =
        config.zone === 'fail_once' && editCalls === 1 && failingZone;
      const zero = config.zone === 'zero_twice' && failingZone;
      writeFileSync(
        args.at(-1)!,
        config.zone === 'bad_json' && failingZone
          ? 'invalid'
          : JSON.stringify({
              numPassedTests: zero ? 0 : 6,
              numFailedTests: fail ? 1 : 0,
            }),
      );
      return fail
        ? {
            exitCode: 1,
            stdout: '',
            outputTail: `Zone mismatch at ${root} TOKEN=ghp_very_fake_secret`,
          }
        : ok();
    }
    if (args[0] === 'auth') return ok('ghp_very_fake_secret');
    if (args[0] === 'pr') {
      pr = true;
      await config.beforePrResponse?.(options.cwd);
      return ok('https://github.com/yazin-hub/greenwitness/pull/17');
    }
    if (args.some((arg) => arg.endsWith('/pulls')))
      return ok(JSON.stringify(pr ? [{ number: 17, state: 'open' }] : []));
    if (args.some((arg) => arg.endsWith('/check-runs')))
      return ok(
        JSON.stringify({
          check_runs:
            config.gate === 'timeout'
              ? []
              : [
                  {
                    id: 1,
                    name: 'SonarQube Cloud Quality Gate',
                    head_sha: config.gate === 'wrong_commit' ? base : remote,
                    status: 'completed',
                    conclusion:
                      config.gate === 'github_failed' ? 'failure' : 'success',
                  },
                ],
        }),
      );
    throw new Error('Unexpected mocked command');
  });
  const fetcher = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/issues/search')
      return Response.json({
        paging: { total: config.issues?.length ?? 1 },
        issues: config.issues ?? [issue],
      });
    if (url.pathname === '/api/qualitygates/project_status') {
      const fail =
        config.gate === 'fail_twice' ||
        (config.gate === 'fail_once' && remote === first);
      return Response.json({
        projectStatus: {
          status: fail ? 'ERROR' : 'OK',
          conditions: fail
            ? [{ metricKey: 'new_reliability_rating', status: 'ERROR' }]
            : [],
        },
      });
    }
    throw new Error('Unexpected network access');
  });
  const home = join(root, 'home');
  const options = {
    root,
    home,
    command,
    fetch: fetcher,
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
  };
  return { options, command, agent, fetcher };
}

it('picks a deterministic eligible issue independent of response order', () => {
  const entries = [
    { ...issue, key: 'B', severity: 'INFO' },
    { ...issue, key: 'A' },
    { ...issue, key: '0', status: 'CLOSED' },
    { ...issue, key: '0', severity: 'CRITICAL' },
    { ...issue, key: '0', type: 'VULNERABILITY' },
    {
      ...issue,
      key: '0',
      component: 'yazin-hub_greenwitness:src/../package.json',
    },
    { ...issue, key: '0', component: 'other:src/test.ts' },
  ];
  for (const input of [entries, [...entries].reverse()])
    expect(selectIssue(input)).toMatchObject({ key: 'A', file, line: 5 });
  expect(
    selectIssue([
      { ...issue, component: 'yazin-hub_greenwitness:tests/source.ts' },
    ]),
  ).toBeNull();
});

it.each([
  [`1\t1\t${file}\0`, diff, true],
  [`1\t1\t${file}\u00001\t0\ttests/regression.test.ts\0`, diff, true],
  ['1\t1\tpackage.json\0', diff, false],
  [`80\t1\t${file}\0`, diff, false],
  [`-\t-\t${file}\0`, diff, false],
  [`1\t1\t${file}\0`, diff.replace('+after', '+// NOSONAR'), false],
  [`1\t1\t${file}\0`, diff.replace('+after', '+++ eslint-disable'), false],
  [`1\t1\t${file}\0`, `${diff}new file mode 120000\n`, false],
  [`1\t1\t${file}\u00001\t1\ttests/../bad\0`, diff, false],
])(
  'validates exact scope, text, modes and line budget %#',
  (stat, patch, allowed) => {
    expect(allowedDiff(file, stat, patch)).toBe(allowed);
  },
);

it('rejects a disallowed diff before creating a commit or running either gate', async () => {
  const { options, command } = harness({ stat: '1\t1\tpackage.json\0' });
  expect(await runNightCrew(options)).toMatchObject({
    status: 'needs_human',
    reason: 'Candidate diff rejected',
    rounds: [],
  });
  expect(
    command.mock.calls.some(
      ([, args]) => args.includes('commit-tree') || args[0] === 'test',
    ),
  ).toBe(false);
});

it('passes both gates for the exact pushed commit and saves sanitized UTC evidence', async () => {
  const { options, command, agent, fetcher } = harness();
  const result = await runNightCrew(options);
  expect(result).toMatchObject({
    status: 'ready_for_human_merge',
    rounds: [
      {
        commit: first,
        diff,
        tirion: {
          sessionId: 'test-tirion-session',
          inputTokens: 410,
          outputTokens: 75,
        },
        published: { pr: 17, commit: first },
        gatekeeper: { outcome: 'passed', github: 'success', sonar: 'OK' },
      },
    ],
  });
  expect(
    command.mock.calls
      .filter(([program, args]) => program === 'git' && args.includes('push'))
      .map(([, args]) => args.at(-1)),
  ).toEqual([`${first}:refs/heads/nightcrew/${result.id}`]);
  expect(
    command.mock.calls
      .filter(([program, args]) => program === 'npm' && args[0] === 'test')
      .map(([, , opts]) => opts.env.TZ),
  ).toEqual(zones);
  expect(agent.mock.calls[0]?.[0]).toMatchObject({
    command: 'tirion',
    cwd: 'repo',
    env: { HOME: options.home },
  });
  expect(agent.mock.calls[0]?.[0].env).not.toHaveProperty('GH_TOKEN');
  expect(
    command.mock.calls
      .filter(([program]) => program === 'npm')
      .every(([, , opts]) => !opts.env.GH_TOKEN),
  ).toBe(true);
  const [search, sonar] = fetcher.mock.calls;
  expect(new URL(String(search?.[0])).searchParams.get('branch')).toBe('main');
  expect(new URL(String(search?.[0])).searchParams.get('resolved')).toBe(
    'false',
  );
  expect(search?.[1]?.headers).toBeUndefined();
  expect(new URL(String(sonar?.[0])).searchParams.get('pullRequest')).toBe(
    '17',
  );
  for (const extension of ['json', 'jsonl']) {
    const contents = readFileSync(
      join(root, 'runs', 'sanitized', `nightcrew-${result.id}.${extension}`),
      'utf8',
    );
    expect(contents).toContain('2026-01-01T00:00:00.000Z');
    expect(contents).not.toContain(root);
    expect(contents).not.toContain('ghp_very_fake_secret');
  }
});

it('uses failing timezone output for one revision, then runs both gates on the revised commit', async () => {
  const { options, command, agent } = harness({ zone: 'fail_once' });
  const report = await runNightCrew(options);
  expect(report.status).toBe('ready_for_human_merge');
  expect(report.rounds[0]?.witness?.matrix[2]).toMatchObject({
    zone: 'Asia/Kolkata',
    passed: 6,
    failed: 1,
    ok: false,
  });
  expect(report.rounds[0]?.published).toBeUndefined();
  expect(report.rounds[1]?.gatekeeper?.commit).toBe(second);
  expect(agent).toHaveBeenCalledTimes(2);
  const prompt = agent.mock.calls[1]?.[0].stdin;
  expect(prompt).toContain('Asia/Kolkata: 6 passed, 1 failed');
  expect(prompt).toContain('Zone mismatch');
  expect(prompt).not.toContain(root);
  expect(prompt).not.toContain('ghp_very_fake_secret');
  expect(
    command.mock.calls.filter(([, args]) => args[0] === 'test'),
  ).toHaveLength(8);
});

it.each(['zero_twice', 'bad_json'] as const)(
  'fails closed for %s and never exceeds two Tirion calls',
  async (zone) => {
    const { options, agent, fetcher } = harness({ zone });
    const report = await runNightCrew(options);
    expect(report).toMatchObject({
      status: 'needs_human',
      reason: 'Gate 1 failed',
    });
    expect(report.rounds[0]?.witness?.matrix[2]).toMatchObject({
      passed: 0,
      failed: 0,
      ok: false,
    });
    expect(agent).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenCalledTimes(1);
  },
);

it.each(['fail_once', 'fail_twice', 'github_failed'] as const)(
  'rechecks both gates on the same PR after %s',
  async (gate) => {
    const { options, command, agent } = harness({ gate });
    const report = await runNightCrew(options);
    expect(report.status).toBe(
      gate === 'fail_once' ? 'ready_for_human_merge' : 'needs_human',
    );
    expect(report.rounds.map((round) => round.published)).toEqual([
      { pr: 17, commit: first },
      { pr: 17, commit: second },
    ]);
    expect(report.rounds[0]?.gatekeeper).toMatchObject({ outcome: 'failed' });
    expect(agent.mock.calls[1]?.[0].stdin).toContain('Gate 2 failed');
    expect(
      command.mock.calls.filter(([, args]) => args[0] === 'pr'),
    ).toHaveLength(1);
    expect(
      command.mock.calls
        .filter(([, args]) => args.includes('push'))
        .map(([, args]) => args.at(-1)),
    ).toEqual(
      [first, second].map(
        (commit) => `${commit}:refs/heads/nightcrew/${report.id}`,
      ),
    );
    expect(
      command.mock.calls.filter(([, args]) => args[0] === 'test'),
    ).toHaveLength(8);
  },
);

it.each(['timeout', 'wrong_commit'] as const)(
  'times out without calling Sonar for %s',
  async (gate) => {
    const { options, command, fetcher, agent } = harness({ gate });
    const report = await runNightCrew(options);
    expect(report).toMatchObject({
      status: 'needs_human',
      reason: 'Gate 2 timed out',
      rounds: [
        {
          gatekeeper: {
            outcome: 'timeout',
            github: gate === 'wrong_commit' ? 'wrong_commit' : 'missing',
          },
        },
      ],
    });
    expect(options.now() - stamp).toBe(20 * 60_000);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(agent).toHaveBeenCalledOnce();
    expect(
      command.mock.calls.filter(([, args]) =>
        args.some((arg) => arg.endsWith('/check-runs')),
      ),
    ).toHaveLength(80);
  },
);

it.each([true, false])(
  'dry run (failing=%s) stops after gate 1 and preserves dry-run on resume',
  async (failing) => {
    const { options, command, fetcher, agent } = harness(
      failing ? { zone: 'fail_once' } : {},
    );
    const report = await runNightCrew({ ...options, dryRun: true });
    expect(report).toMatchObject({
      status: 'needs_human',
      dryRun: true,
      rounds: [{ witness: { passed: !failing } }],
    });
    expect((await runNightCrew({ ...options, resume: report.id })).dryRun).toBe(
      true,
    );
    expect(
      command.mock.calls.some(
        ([program, args]) => program === 'gh' || args.includes('push'),
      ),
    ).toBe(false);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(agent).toHaveBeenCalledOnce();
  },
);

it('does not start Tirion when there is no match', async () => {
  const { options, agent, command } = harness({ issues: [] });
  expect((await runNightCrew(options)).status).toBe('nothing_to_do');
  expect(agent).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});

it.each([
  [{ headChanged: true }, 'needs_human', 'Tirion changed HEAD'],
  [{ agentFailed: true }, 'needs_human', 'Tirion did not complete'],
  [{ timeout: true }, 'budget_exceeded', 'wall_clock'],
] as const)(
  'fails closed after an invalid agent outcome %j',
  async (config, status, reason) => {
    const { options, agent } = harness(config);
    expect(await runNightCrew(options)).toMatchObject({ status, reason });
    expect(agent).toHaveBeenCalledOnce();
  },
);

it('adds exactly the two Tirion writable paths and keeps the existing sandbox constraints', async () => {
  const { options, agent } = harness();
  agent.mockImplementation(async function (this: LocalSandbox, input) {
    expect(this).toHaveProperty('policy.extraWritablePaths', [
      join(options.home, '.tirion'),
      join(options.home, 'Library', 'Application Support', 'Tirion', 'runtime'),
    ]);
    expect(this).toHaveProperty('policy.confineShell', 'required');
    const args = input.args ?? [];
    expect(args[args.indexOf('--prompt-permission-mode') + 1]).toBe(
      'fail-on-ask',
    );
    expect(args[args.indexOf('--deny-tool') + 1]).toBe('shell');
    return mockResult(input);
  });
  const report = await runNightCrew({ ...options, dryRun: true });
  expect(report.rounds[0]?.witness?.passed).toBe(true);
});

it('retains only sanitized, bounded failure diagnostics in the Tirion receipt and log', async () => {
  const { options, agent } = harness();
  agent.mockImplementation(async (input) =>
    mockResult(input, {
      ...tirionResult,
      exit_code: 1,
      exit_classification: 'write_failed',
      error: `Operation not permitted: ${options.home}/.tirion TOKEN=ghp_very_fake_secret ${'x'.repeat(350)}`,
    }),
  );
  const report = await runNightCrew(options);
  expect(report.reason).toBe('Tirion did not complete');
  const record = readFileSync(
    join(options.home, '.greenwitness', 'nightcrew', report.id, 'edit-1.json'),
    'utf8',
  );
  const prefix = 'Operation not permitted: [path]/.tirion TOKEN=[redacted] ';
  const error = prefix.padEnd(300, 'x');
  const diagnostics = {
    completed: false,
    exitClassification: 'write_failed',
    error,
  };
  expect(JSON.parse(record)).toMatchObject({ receipt: diagnostics });
  expect(report.events).toContainEqual(
    expect.objectContaining({ step: 'tirion', ...diagnostics }),
  );
  expect(record).not.toContain(options.home);
  expect(record).not.toContain('ghp_very_fake_secret');
});

it.each(['first', 'revision'] as const)(
  'reports a completed %s call with no edits as a no-op',
  async (empty) => {
    const { options, command } = harness({
      empty,
      ...(empty === 'revision' ? { zone: 'fail_once' } : {}),
      envelope: (home) => ({
        ...tirionResult,
        final_text: `Patch not applied at ${home} TOKEN=ghp_very_fake_secret ${'x'.repeat(310)}`,
      }),
    });
    const report = await runNightCrew(options);
    expect(report).toMatchObject({
      status: 'needs_human',
      reason: 'Tirion made no change',
    });
    expect(report.events).toContainEqual(
      expect.objectContaining({
        step: 'tirion_no_change',
        attempt: empty === 'first' ? 1 : 2,
        finalText: 'Patch not applied at [path] TOKEN=[redacted] '.padEnd(
          300,
          'x',
        ),
      }),
    );
    expect(
      command.mock.calls.filter(([, args]) => args.includes('commit-tree')),
    ).toHaveLength(empty === 'first' ? 0 : 1);
  },
);

function latch<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it.each(['commit', 'pr'] as const)(
  'recovers an interrupted %s side effect without re-calling Tirion or duplicating the PR',
  async (point) => {
    const interrupted = latch<string>();
    const release = latch<void>();
    const pause = async (directory: string) => {
      if (directory.includes('/snapshot/')) return;
      interrupted.resolve(directory);
      await release.promise;
    };
    const { options, command, agent } = harness(
      point === 'pr' ? { beforePrResponse: pause } : { beforeUpdate: pause },
    );
    let id = '';
    const original = runNightCrew({
      ...options,
      onStart: (value) => {
        id = value;
      },
    });
    try {
      const directory = await Promise.race([
        interrupted.promise,
        original.then((result) => {
          throw new Error(`Did not pause: ${result.reason}`);
        }),
      ]);
      const snapshot = join(root, 'snapshot');
      const snapshotHome = join(snapshot, 'home');
      const target = join(snapshotHome, '.greenwitness', 'nightcrew', id);
      mkdirSync(target, { recursive: true });
      // No writer is running at this point; copy the on-disk state as it would be after a stop.
      cpSync(directory, target, { recursive: true });
      cpSync(join(root, 'runs'), join(snapshot, 'runs'), { recursive: true });
      const result = await runNightCrew({
        ...options,
        root: snapshot,
        home: snapshotHome,
        resume: id,
      });
      expect(result.status).toBe('ready_for_human_merge');
      expect(result.events).toContainEqual(
        expect.objectContaining({ step: 'resume' }),
      );
      expect(agent).toHaveBeenCalledOnce();
      expect(
        command.mock.calls.filter(([, args]) => args[0] === 'pr'),
      ).toHaveLength(1);
      expect(
        command.mock.calls.filter(([, args]) => args.includes('push')),
      ).toHaveLength(1);
    } finally {
      release.resolve();
      await original;
    }
  },
);

it('commits and checks out the exact patch with real local Git and no remote network', async () => {
  const { options, agent } = harness();
  const source = join(root, 'upstream');
  mkdirSync(join(source, dirname(file)), { recursive: true });
  const git = async (...args: string[]) => {
    const result = await crewCommand('git', args, {
      cwd: source,
      env: { ...crewEnvironment(root), ...isolatedGitEnvironment },
      timeoutMs: 5000,
    });
    expect(result.exitCode, result.outputTail).toBe(0);
    return result.stdout.trim();
  };
  await git('init', '--template=', '-b', 'main');
  writeFileSync(join(source, file), 'before\n');
  await git('add', '--', file);
  await git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@localhost',
    'commit',
    '--no-gpg-sign',
    '-m',
    'Seed',
  );
  const originalHead = await git('rev-parse', 'HEAD');
  agent.mockImplementation(async (input) => {
    const args = input.args ?? [];
    const editor = dirname(args[args.indexOf('--result-file') + 1]!);
    const metadata = join(dirname(editor), 'edit.git');
    expect(readFileSync(join(metadata, 'config'), 'utf8')).not.toContain(
      '[remote',
    );
    writeFileSync(join(editor, 'repo', file), 'after\n');
    return mockResult(input);
  });
  const command: CrewCommand = (program, args, config) =>
    program === 'git'
      ? crewCommand(
          'git',
          args.map((arg) =>
            arg === 'https://github.com/yazin-hub/greenwitness.git'
              ? source
              : arg,
          ),
          config,
        )
      : options.command(program, args, config);
  const report = await runNightCrew({ ...options, command, dryRun: true });
  expect(report.reason).toContain('Dry run: gate 1 passed');
  expect(report.rounds[0]?.commit).not.toBe(originalHead);
  expect(report.rounds[0]?.diff).toContain('-before\n+after');
  expect(await git('rev-parse', 'HEAD')).toBe(originalHead);
  const workspace = join(
    options.home,
    '.greenwitness',
    'nightcrew',
    report.id,
    'witness',
  );
  expect(readFileSync(join(workspace, file), 'utf8')).toBe('after\n');
});

it('drops raw Tirion output and handles an envelope without usage metadata', async () => {
  const { options, agent } = harness();
  agent.mockImplementation(async (input) =>
    mockResult(input, {
      exit_code: 0,
      outcome: { status: 'completed' },
      final_text: 'raw child text',
    }),
  );
  const report = await runNightCrew({ ...options, dryRun: true });
  expect(report.rounds[0]?.tirion).toEqual({
    completed: true,
    sessionId: null,
    inputTokens: null,
    outputTokens: null,
  });
  const args = agent.mock.calls[0]?.[0].args ?? [];
  expect(existsSync(args[args.indexOf('--result-file') + 1]!)).toBe(false);
  expect(JSON.stringify(report)).not.toContain('raw child text');
});

it('projects only the GitHub credential into gh and supports its stored login', () => {
  vi.stubEnv('GH_TOKEN', undefined);
  vi.stubEnv('GITHUB_TOKEN', 'fallback-token');
  vi.stubEnv('SONAR_TOKEN', 'unrelated');
  expect(githubEnvironment(root)).toMatchObject({
    GH_TOKEN: 'fallback-token',
    GH_PROMPT_DISABLED: '1',
  });
  expect(githubEnvironment(root)).not.toHaveProperty('SONAR_TOKEN');
  vi.stubEnv('GITHUB_TOKEN', undefined);
  expect(githubEnvironment(root)).not.toHaveProperty('GH_TOKEN');
});

it('returns nonzero for a failed dry run and reports startup errors without echoing them', async () => {
  const { options } = harness({ zone: 'fail_once' });
  const out = vi.fn();
  const err = vi.fn();
  expect(
    await nightcrewCli(
      ['--dry-run'],
      () => runNightCrew({ ...options, dryRun: true }),
      out,
      err,
    ),
  ).toBe(1);
  expect(
    await nightcrewCli(
      [],
      async () => {
        throw new Error('untrusted launch error');
      },
      out,
      err,
    ),
  ).toBe(1);
  expect(err).toHaveBeenCalledWith(expect.stringContaining('could not finish'));
  expect(err).not.toHaveBeenCalledWith(
    expect.stringContaining('untrusted launch error'),
  );
});

it('parses CLI arguments and reports the run ID without starting real commands', async () => {
  const { options } = harness({ issues: [] });
  const run = vi.fn<typeof runNightCrew>((input) =>
    runNightCrew({
      ...options,
      ...(input.resume ? { resume: input.resume } : {}),
      ...(input.dryRun ? { dryRun: input.dryRun } : {}),
      ...(input.onStart ? { onStart: input.onStart } : {}),
    }),
  );
  const out = vi.fn();
  const err = vi.fn();
  expect(await nightcrewCli(['--resume', '../../escape'], run, out, err)).toBe(
    2,
  );
  expect(run).not.toHaveBeenCalled();
  expect(await nightcrewCli(['--dry-run'], run, out, err)).toBe(0);
  expect(out).toHaveBeenCalledWith(expect.stringMatching(/^Night Crew run: /u));
  expect(out).toHaveBeenCalledWith(expect.stringContaining('nothing_to_do'));
});
