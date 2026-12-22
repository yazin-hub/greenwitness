import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import {
  installRecipe,
  replay,
  testArgs,
  type Execute,
} from '../src/runner/replay-engine.js';
import {
  classify,
  redactReplayText,
  replayTarget,
  sanitizeOutput,
  summarize,
  verifySha,
} from '../src/runner/replay-target.js';
import {
  localReplay,
  processExecutor,
  replayCli,
} from '../src/runner/replay.js';

const base = replayTarget.expectedImageDigest;
const image = `sha256:${'b'.repeat(64)}`;
const pass = 'Test Files  1 passed (1)\n     Tests  3 passed (3)';
const fail = 'Test Files  1 failed (1)\n     Tests  1 failed | 2 passed (3)';

function commands() {
  let builds = 0;
  return vi.fn<Execute>((tool, args) => {
    const ok = (output = '') => ({ output, exitCode: 0 });
    if (tool === 'git' && args[2] === 'rev-parse') {
      return ok(
        args[3]?.includes('v3.3.0')
          ? replayTarget.versions.buggy.sha
          : replayTarget.versions.fixed.sha,
      );
    }
    if (tool === 'docker' && args[0] === 'image' && args[1] === 'inspect')
      return ok(
        args[3] === '{{.Id}}'
          ? image
          : JSON.stringify(['unrelated:tag', `node@${base}`]),
      );
    if (tool === 'docker' && args[0] === 'build') {
      builds++;
      return ok('Build finished; output is not an image ID');
    }
    if (tool === 'docker' && args[0] === 'run') {
      const failed = builds === 1 && args.includes('TZ=America/New_York');
      return { exitCode: failed ? 1 : 0, output: failed ? fail : pass };
    }
    return ok();
  });
}

function options(execute: Execute) {
  return {
    id: 'fixture',
    target: replayTarget,
    mirror: '/cache/mirror',
    workspace: '/cache/run',
    initializeMirror: true,
    pathsToRedact: ['/cache/run'],
    prepare: vi.fn(),
    execute,
    save: vi.fn(),
  };
}

it('fetches and verifies both commits before execution and builds exactly two immutable test images', () => {
  const run = commands();
  const config = options(run);
  const result = replay(config);
  expect(result.verdict).toBe('CI blind spot reproduced');
  expect(result.runs).toHaveLength(18);
  expect(config.save).toHaveBeenCalledTimes(18);
  expect(config.prepare).toHaveBeenCalledWith(
    '/cache/run/buggy',
    installRecipe,
  );
  expect(installRecipe).toContain(
    [
      'ADD --chown=node:node source.tar /home/node/replay/',
      'WORKDIR /home/node/replay',
      'RUN chown node:node /home/node/replay',
      'USER node',
      'RUN npm ci --ignore-scripts --no-audit --no-fund && test -f node_modules/vitest/vitest.mjs',
    ].join('\n'),
  );
  const args = run.mock.calls.map(([, command]) => command);
  expect(args[2]).toEqual([
    '--git-dir',
    '/cache/mirror',
    'fetch',
    '--no-tags',
    '--depth=1',
    replayTarget.repo,
    'refs/tags/v3.3.0:refs/tags/v3.3.0',
    'refs/tags/v3.3.1:refs/tags/v3.3.1',
  ]);
  expect(args[3]).toContain('refs/tags/v3.3.0^{commit}');
  expect(args[4]).toContain('refs/tags/v3.3.1^{commit}');
  expect(args.filter((command) => command[0] === 'build')).toHaveLength(2);
  expect(args.find((command) => command[0] === 'build')).toContain(
    `BASE_IMAGE=node@${base}`,
  );
  expect(args.find((command) => command[0] === 'build')).not.toContain(
    '--quiet',
  );
  expect(args).toContainEqual([
    'image',
    'inspect',
    '--format',
    '{{.Id}}',
    'greenwitness-replay:fixture-buggy',
  ]);
  expect(args.find((command) => command[2] === 'archive')).toContain(
    replayTarget.versions.buggy.sha,
  );
  expect(result.runs[0]).toMatchObject({
    version: 'buggy',
    sha: replayTarget.versions.buggy.sha,
    tz: 'UTC',
    repeat: 1,
    imageDigest: base,
    testImageId: image,
    exitCode: 0,
    durationMs: expect.any(Number),
    startedAt: expect.stringMatching(/Z$/),
    finishedAt: expect.stringMatching(/Z$/),
  });
});

it('rejects a different local Node repository digest before doing any other work', () => {
  const execute = vi.fn<Execute>(() => ({
    exitCode: 0,
    output: JSON.stringify([`node@${image}`]),
  }));
  expect(() => replay(options(execute))).toThrow(
    `Digest mismatch for ${replayTarget.image}: expected ${base}`,
  );
  expect(execute).toHaveBeenCalledExactlyOnceWith(
    'docker',
    [
      'image',
      'inspect',
      '--format',
      '{{json .RepoDigests}}',
      replayTarget.image,
    ],
    10_000,
  );
});

it('accepts the configured digest among multiple references to the local image', () => {
  const execute = commands();
  execute.mockImplementationOnce(() => ({
    exitCode: 0,
    output: JSON.stringify([
      null,
      `node@${image}`,
      `docker.io/library/node@${base}`,
    ]),
  }));
  expect(replay(options(execute)).imageDigest).toBe(base);
});

it.each(['not JSON', 'null', '["node@not-a-digest"]'])(
  'reports an unverifiable registry digest for %s',
  (output) => {
    expect(() => replay(options(() => ({ exitCode: 0, output })))).toThrow(
      `no verifiable registry digest; expected ${base}`,
    );
  },
);

it('constructs a restricted offline test with only TZ forwarded', () => {
  expect(
    testArgs(image, 'owned', 'Asia/Kolkata', replayTarget.testFile),
  ).toEqual([
    'run',
    '--rm',
    '--name',
    'owned',
    '--pull',
    'never',
    '--network',
    'none',
    '--user',
    '1000:1000',
    '--memory',
    '1536m',
    '--memory-swap',
    '1536m',
    '--pids-limit',
    '256',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '-e',
    'TZ=Asia/Kolkata',
    '-e',
    'HTTP_PROXY=',
    '-e',
    'http_proxy=',
    '-e',
    'HTTPS_PROXY=',
    '-e',
    'https_proxy=',
    '-e',
    'FTP_PROXY=',
    '-e',
    'ftp_proxy=',
    '-e',
    'NO_PROXY=',
    '-e',
    'no_proxy=',
    '-e',
    'ALL_PROXY=',
    '-e',
    'all_proxy=',
    image,
    'npx',
    '--no-install',
    'vitest',
    'run',
    'src/getISOWeek/test.ts',
  ]);
});

it('uses absolute tools, a restricted environment, bounded execution and sanitized timeout diagnostics', () => {
  const success = {
    pid: 1,
    status: 0,
    signal: null,
    stdout: 'digest',
    stderr: 'warning',
    output: ['', 'digest', 'warning'],
  };
  const launch = vi
    .fn<NonNullable<Parameters<typeof processExecutor>[2]>>()
    .mockReturnValueOnce(success)
    .mockReturnValueOnce({
      ...success,
      status: null,
      stdout: '',
      stderr: '',
      error: Object.assign(new Error('/private/fixture'), {
        code: 'ETIMEDOUT',
      }),
    })
    .mockReturnValueOnce({
      ...success,
      status: null,
      stdout: '',
      stderr: '',
      error: new Error('/private/fixture'),
    });
  const execute = processExecutor(
    '/home/example',
    { git: '/usr/bin/git', docker: '/usr/bin/docker' },
    launch,
  );
  expect(execute('docker', ['image', 'inspect'], 100)).toEqual({
    exitCode: 0,
    stdout: 'digest',
    output: 'warning\ndigest',
    interrupted: false,
  });
  expect(launch.mock.calls[0]).toEqual([
    '/usr/bin/docker',
    ['image', 'inspect'],
    expect.objectContaining({
      shell: false,
      timeout: 100,
      killSignal: 'SIGKILL',
      env: {
        PATH: '/usr/bin:/bin',
        LANG: 'C',
        CI: 'true',
        HOME: '/home/example',
      },
    }),
  ]);
  expect(execute('docker', ['run'], 10).output).toBe('Process timed out.');
  expect(execute('git', ['fetch'], 20)).toMatchObject({
    interrupted: true,
    output: 'Process could not complete.',
  });
  expect(launch.mock.calls[2]?.[2].env).toEqual({
    PATH: '/usr/bin:/bin',
    LANG: 'C',
    CI: 'true',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  });
});

it('rejects missing, malformed, or different SHA output and aborts before installing on mismatch', () => {
  const { tag, sha } = replayTarget.versions.buggy;
  expect(verifySha(tag, `${sha}\n`, sha)).toBe(sha);
  for (const value of ['', `${sha}\n${sha}`, 'a'.repeat(40)])
    expect(() => verifySha(tag, value, sha)).toThrow(
      `Commit verification failed for ${tag}`,
    );
  const original = commands();
  const config = options((tool, args, duration) =>
    tool === 'git' && args[2] === 'rev-parse'
      ? { exitCode: 0, output: 'a'.repeat(40) }
      : original(tool, args, duration),
  );
  expect(() => replay(config)).toThrow(`Commit verification failed for ${tag}`);
  expect(config.prepare).not.toHaveBeenCalled();
  expect(config.save).not.toHaveBeenCalled();
});

it('fails safely on missing image and refuses a digest from another repository', () => {
  expect(() =>
    replay(options(() => ({ exitCode: 1, output: 'TOKEN=private' }))),
  ).toThrow(/inspection.*TOKEN=\[redacted\]/);
  expect(() =>
    replay(
      options(() => ({
        exitCode: 0,
        output: JSON.stringify([`other@${base}`]),
      })),
    ),
  ).toThrow('no verifiable registry digest');
});

it.each([
  [
    '#8 2.15 npm error path /home/node/replay/node_modules',
    'npm error path [home]/replay/node_modules',
  ],
  [
    "npm ERR! Error: EACCES: permission denied, mkdir '/var/lib/replay/node_modules'",
    '/var/lib/replay/node_modules',
  ],
])(
  'keeps the first npm code and install path even before the retained log tail',
  (pathLine, expected) => {
    const original = commands();
    const execute = vi.fn<Execute>((tool, args, timeout) =>
      args[0] === 'build'
        ? {
            exitCode: 243,
            output: [
              '#8 2.14 npm error code EACCES',
              pathLine,
              'npm error code SECOND',
              ...Array<string>(50).fill('npm error permission help'),
              'npm error token=synthetic-secret',
            ].join('\n'),
          }
        : original(tool, args, timeout),
    );
    expect(() => replay(options(execute))).toThrow(
      'Installing locked dependencies for v3.3.0 failed. #8 2.14 npm error code EACCES',
    );
    expect(() => replay(options(execute))).toThrow(expected);
    expect(() => replay(options(execute))).toThrow(/token=\[redacted\]$/);
    expect(execute.mock.calls.some(([, args]) => args[0] === 'run')).toBe(
      false,
    );
  },
);

it('marks timed-out Docker runs inconclusive and removes their owned containers', () => {
  const original = commands();
  const execute = vi.fn<Execute>((tool, args, duration) =>
    args[0] === 'run' && args.includes('TZ=America/New_York')
      ? { exitCode: null, interrupted: true, output: 'Process timed out.' }
      : original(tool, args, duration),
  );
  const result = replay(options(execute));
  expect(result.reproduced).toBe(false);
  expect(
    result.matrix.find(
      ({ version, tz }) => version === 'buggy' && tz === 'America/New_York',
    ),
  ).toMatchObject({ pass: 0, fail: 0, inconclusive: 3 });
  expect(execute).toHaveBeenCalledWith(
    'docker',
    ['container', 'rm', '-f', 'greenwitness-fixture-4'],
    10_000,
  );
  expect(execute).toHaveBeenCalledWith(
    'docker',
    ['image', 'rm', 'greenwitness-replay:fixture-fixed'],
    30_000,
  );
});

it('requires unique repeats, all NYC failures and UTC passes for buggy, and all fixed passes', () => {
  const { runs } = replay(options(commands()));
  expect(summarize(replayTarget, runs).reproduced).toBe(true);
  expect(summarize(replayTarget, runs.slice(1)).reproduced).toBe(false);
  const duplicate = runs.map((run, index) =>
    index === 1 ? { ...run, repeat: 1 } : run,
  );
  expect(summarize(replayTarget, duplicate).reproduced).toBe(false);
  for (const index of [0, 3, 9, 12, 15]) {
    expect(
      summarize(
        replayTarget,
        runs.map((run, i) =>
          i === index ? { ...run, outcome: 'inconclusive' } : run,
        ),
      ).reproduced,
    ).toBe(false);
  }
  expect(classify(1, 'Test Files  1 failed (1)\n  Tests  no tests')).toBe(
    'inconclusive',
  );
  expect(classify(125, fail)).toBe('inconclusive');
  expect(classify(0, 'No test files found')).toBe('inconclusive');
});

it('redacts credentials and known home paths before returning only the bounded tail', () => {
  const output = `${'earlier\n'.repeat(50)}\u001b[31mTOKEN="secret value"\u001b[0m\nAuthorization: Bearer fake-value\nhttps://bob:pass@example.org\n/home/alice/source /Users/bob/notes /custom/private/file\n-----BEGIN PRIVATE KEY-----\nprivate material\n-----END PRIVATE KEY-----\nghp_example\n${'x'.repeat(700)}`;
  const sanitized = sanitizeOutput(output, ['/custom/private']);
  expect(sanitized).toHaveLength(40);
  expect(sanitized.slice(-7)).toEqual([
    'TOKEN=[redacted]',
    '[redacted authorization]',
    'https://[redacted]@example.org',
    '[home]/source [home]/notes [path]/file',
    '[redacted key]',
    '[redacted]',
    'x'.repeat(500),
  ]);
});

it.each([
  ['Authorization: Bearer value tail', '[redacted authorization] tail'],
  ['AUTHORIZATION \t=\tBasic value', '[redacted authorization]'],
  ['authorization \nvalue', '[redacted authorization]'],
  [
    'bearer value basic value',
    '[redacted authorization] [redacted authorization]',
  ],
  ['authorization basic', '[redacted authorization]'],
  ['authorization:value', 'authorization:value'],
  ['preauthorization: value', 'preauthorization: value'],
  [`authorization${' '.repeat(10_000)}`, `authorization${' '.repeat(10_000)}`],
])('preserves authorization redaction for case %#', (input, output) => {
  expect(redactReplayText(input, [])).toBe(output);
});

it('validates CLI arguments and writes only sanitized evidence to SQLite and JSON with mocked execution', async () => {
  const temp = mkdtempSync(
    join(realpathSync(tmpdir()), 'greenwitness replay '),
  );
  const root = join(temp, 'repo');
  const home = join(temp, 'home');
  try {
    mkdirSync(root);
    mkdirSync(home);
    const original = commands();
    const run = vi.fn(() =>
      localReplay(root, home, (tool, args, duration) => {
        const result = original(tool, args, duration);
        return args[0] === 'run'
          ? { ...result, output: `TOKEN=private\n${result.output}` }
          : result;
      }),
    );
    const out = vi.fn();
    const error = vi.fn();
    const args = ['--target', replayTarget.id];
    expect(await replayCli(['--target', 'other'], run, out, error, [])).toBe(2);
    expect(run).not.toHaveBeenCalled();
    expect(await replayCli(args, run, out, error, [])).toBe(0);
    expect(out).toHaveBeenCalledWith('v3.3.0 | America/New_York | 0 | 3 | 0');
    expect(out).toHaveBeenCalledWith('CI blind spot reproduced');
    const [filename] = readdirSync(join(root, 'runs', 'sanitized'));
    const report = readFileSync(
      join(root, 'runs', 'sanitized', filename!),
      'utf8',
    );
    expect(JSON.parse(report)).toMatchObject({
      reproduced: true,
      imageDigest: base,
    });
    expect(report).toContain('TOKEN=[redacted]');
    expect(report).not.toContain('TOKEN=private');
    const db = new DatabaseSync(join(root, '.local', 'experiments.sqlite'), {
      readOnly: true,
    });
    try {
      const rows = db
        .prepare('SELECT target, evidence FROM historical_replay_runs')
        .all();
      expect(rows).toHaveLength(18);
      expect(rows[0]).toMatchObject({
        target: replayTarget.id,
        evidence: expect.stringContaining('TOKEN=[redacted]'),
      });
    } finally {
      db.close();
    }
    expect(
      readdirSync(join(home, '.greenwitness', 'cache')).filter((name) =>
        name.startsWith('replay-'),
      ),
    ).toEqual([]);
    const nested = join(root, 'home');
    expect(() => localReplay(root, nested, original)).toThrow(
      'outside this repository',
    );
    expect(existsSync(nested)).toBe(false);
    expect(
      await replayCli(
        args,
        () => {
          throw new Error('secret=example');
        },
        out,
        error,
        [],
      ),
    ).toBe(1);
    expect(error).toHaveBeenLastCalledWith(
      'GreenWitness replay: secret=[redacted]',
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
