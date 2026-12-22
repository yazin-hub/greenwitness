import { LocalSandbox } from '@future-agi/omega-core';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { progress } from '../src/night/artifacts.js';
import { nightCli } from '../src/night/cli.js';
import {
  baseImage,
  configSchema,
  requestedPairs,
} from '../src/night/config.js';
import {
  discoverZones,
  ensureDisk,
  executeJob,
  nightScratch,
  preflight,
  PreflightError,
  preparePair,
  type Command,
} from '../src/night/containers.js';
import { inconclusive, matrix, type Outcome } from '../src/night/logic.js';
import {
  NightPlanner,
  tirionPlanner,
  type Planner,
} from '../src/night/planner.js';
import { runNight, type NightPaths } from '../src/night/run.js';
import { supervise } from '../src/night/supervisor.js';
import { replayTarget } from '../src/runner/replay-target.js';
import { nightMigration } from '../src/storage/night-migration.js';
import { NightStore } from '../src/storage/night-store.js';
import { mockResult } from './fixtures/tirion-replay.js';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, chmodSync: vi.fn(fs.chmodSync) };
});

const id = '1'.repeat(32);
const zones = ['Asia/Tokyo', 'Africa/Abidjan'];
const buggy = `sha256:${'1'.repeat(64)}`;
const fixed = `sha256:${'2'.repeat(64)}`;
const config = configSchema.parse({
  minFreeGb: 0.25,
  plannerEveryMinutes: 1,
});
const ok = (stdout = '') => ({ exitCode: 0, stdout });
const pass: Outcome = { status: 'pass', files: [], diagnostics: [] };
const fail: Outcome = { ...pass, status: 'fail' };
let root: string;
let store: NightStore;
let at: number;
let paths: NightPaths;

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), 'greenwitness-night-'));
  vi.stubEnv('HOME', root);
  paths = {
    directory: join(root, 'night'),
    scratch: join(root, 'scratch'),
    mirror: join(root, 'mirror'),
  };
  for (const directory of [
    ...Object.values(paths),
    join(paths.directory, 'jobs'),
  ])
    mkdirSync(directory, { mode: 0o700 });
  at = 1_700_000_000_000;
  store = new NightStore(join(root, 'store.sqlite'), () => at);
});
afterEach(() => {
  store.close();
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function outputMount(args: string[]) {
  const mount = args.find((arg) => arg.startsWith('type=bind,'));
  const path = mount?.split('source=')[1]?.split(',target=')[0];
  if (!path) throw new Error('Missing mock mount');
  return path;
}

function isCanary(args: string[]) {
  return args.some((arg) => arg.endsWith('-canary'));
}

const reportCommand = [
  'node_modules/.bin/vitest',
  'run',
  '--reporter=json',
  '--outputFile=/out/report.json',
];
const prepared = { id: buggy, command: reportCommand };
const isJobRun = (args: string[]) =>
  args.includes(reportCommand[0]!) && !args.includes('TZ=Etc/UTC');

function fakeCommands() {
  return vi.fn<Command>(async (tool, args) => {
    if (tool === 'git') {
      if (args[2] === 'rev-parse')
        return ok(
          args[4]?.includes('v3.3.0')
            ? replayTarget.versions.buggy.sha
            : replayTarget.versions.fixed.sha,
        );
      if (args[2] === 'show') return ok('cached evidence');
      if (args[2] === 'ls-tree')
        return ok('package-lock.json\nvitest.config.ts');
      return ok();
    }
    if (args[0] === 'image' && args[1] === 'inspect') {
      if (args[3]?.includes('RepoDigests'))
        return ok(JSON.stringify([args[4]]));
      const version = args[4]?.endsWith('v3.3.0') ? 'buggy' : 'fixed';
      return ok(
        `${version === 'buggy' ? buggy : fixed} ${baseImage}:${replayTarget.versions[version].sha}:c6`,
      );
    }
    if (args[0] === 'run') {
      if (isCanary(args)) {
        writeFileSync(
          join(outputMount(args), 'report.json'),
          'greenwitness-output-ok',
        );
        return ok();
      }
      if (args.includes('-p')) return ok('0.34.6');
      if (args.includes('node')) return ok(JSON.stringify(zones));
      const path = outputMount(args);
      const failed = args.includes(buggy) && args.includes('TZ=Asia/Tokyo');
      writeFileSync(
        join(path, 'report.json'),
        JSON.stringify({
          success: !failed,
          testResults: [
            {
              name: `/home/node/replay/${replayTarget.testFile}`,
              status: failed ? 'failed' : 'passed',
              assertionResults: failed
                ? [
                    {
                      fullName: 'ISO week',
                      status: 'failed',
                      location: { line: 3, column: 1 },
                    },
                  ]
                : [],
            },
          ],
        }),
      );
      return { exitCode: failed ? 1 : 0, stdout: '' };
    }
    return ok();
  });
}

it('persists queue transitions, retry→quarantine and two nonrecursive Stage A confirmation jobs', () => {
  store.create(id, config);
  store.seed(id, 'A', matrix('A', zones, [baseImage]), zones);
  const first = store.claim(id)!;
  expect(first).toMatchObject({
    status: 'running',
    attempts: 1,
    stage: 'A',
    tag: 'v3.3.0',
    kind: 'targeted',
  });
  store.finish(id, first, inconclusive('missing report'), 'first.json');
  const retry = store.claim(id)!;
  expect(retry).toMatchObject({ id: first.id, attempts: 2 });
  expect(() => store.finish(id, first, pass, 'stale.json')).toThrow('Stale');
  store.finish(id, retry, inconclusive('still missing'), 'retry.json');
  expect(store.counts(id)).toMatchObject({ queued: 3, quarantined: 1 });
  const next = store.claim(id)!;
  store.finish(id, next, fail, 'failure.json');
  expect(store.queued(id).map((job) => job.repeat)).toEqual([0, 0, 1, 2]);
  expect([...store.events(id)].map((event) => event.kind)).toContain(
    'quarantine',
  );
});

it('supervises a crashed worker, cleans its old container, and resumes the same attempt sequence after reopening SQLite', async () => {
  store.create(id, config);
  store.seed(id, 'A', matrix('A', zones.slice(0, 1), [baseImage]), zones);
  const run = fakeCommands();
  const launch = vi
    .fn()
    .mockImplementationOnce(async () => {
      const job = store.claim(id)!;
      const stale = join(paths.scratch, `output-${job.id}-${job.attempts}`);
      mkdirSync(stale);
      chmodSync(stale, 0o333);
      return { code: null, signal: 'SIGKILL' };
    })
    .mockImplementationOnce(async () => {
      const reopened = new NightStore(join(root, 'store.sqlite'));
      try {
        const retry = reopened.claim(id)!;
        expect(retry).toMatchObject({ id: 1, attempts: 2, status: 'running' });
        reopened.finish(id, retry, pass, 'unused.json');
        reopened.finish(id, reopened.claim(id)!, pass, 'unused2.json');
        reopened.terminal(id, 'completed');
        return { code: 0 };
      } finally {
        reopened.close();
      }
    });
  expect(
    await supervise({
      store,
      id,
      paths,
      command: run,
      launch,
      maxRestarts: 1,
      signal: new AbortController().signal,
      resume: false,
      backoff: vi.fn(),
    }),
  ).toBe(0);
  expect(run).toHaveBeenCalledWith(
    'docker',
    ['container', 'rm', '-f', `gw-night-${id}-1-1`],
    15_000,
  );
  expect(existsSync(join(paths.scratch, 'output-1-1'))).toBe(false);
  expect([...store.events(id)]).toContainEqual(
    expect.objectContaining({
      kind: 'restart',
      data: { reason: 'worker signal SIGKILL', allowed: true, number: 1 },
    }),
  );
});

it('records a terminal reason without requeueing beyond the restart limit', async () => {
  store.create(id, config);
  store.seed(id, 'A', matrix('A', zones.slice(0, 1), [baseImage]), zones);
  store.claim(id);
  expect(
    await supervise({
      store,
      id,
      paths,
      command: fakeCommands(),
      launch: vi.fn(async () => ({ code: 7 })),
      maxRestarts: 0,
      signal: new AbortController().signal,
      resume: false,
    }),
  ).toBe(1);
  expect(progress(store, id)).toMatchObject({
    status: 'aborted',
    counts: { interrupted: 1, queued: 1 },
  });
  expect([...store.events(id)].at(-1)?.data).toMatchObject({
    reason: 'restart limit reached',
  });
});

it('saves prediction before Stage A and completes both stages despite invalid and rate-limited planner batches', async () => {
  store.create(id, config);
  const baseline = fakeCommands();
  const run = vi.fn<Command>((tool, args, timeout) => {
    if (isJobRun(args)) at += 60_000;
    return baseline(tool, args, timeout);
  });
  const planner = vi
    .fn<Planner>()
    .mockResolvedValue({ tokens: 11, text: '{"order":[999]}' })
    .mockResolvedValueOnce({
      tokens: 10,
      text: '{"representatives":[{"zone":"Asia/Tokyo","failureType":"TOKEN=private offset"}]}',
    })
    .mockRejectedValueOnce(new Error('provider unavailable'));
  await runNight(store, id, paths, run, planner);
  const events = [...store.events(id)];
  expect(events.findIndex((event) => event.kind === 'prediction')).toBeLessThan(
    events.findIndex((event) => event.kind === 'job_start'),
  );
  expect(events).toContainEqual(
    expect.objectContaining({
      kind: 'planner_usage_estimated',
      data: { phase: 'reorder', inputTokens: 100_000 },
    }),
  );
  const calls = run.mock.calls.map(([, args]) => args).filter(isJobRun);
  expect(calls).toHaveLength(12);
  expect(calls[5]).toContain('TZ=Asia/Tokyo');
  expect(calls[5]).not.toContain(replayTarget.testFile);
  expect(planner.mock.calls.length).toBeGreaterThan(2);
  expect(store.night(id)).toMatchObject({ unknown: 1, budget_stop: null });
  const summary = readFileSync(join(paths.directory, 'summary.json'), 'utf8');
  const timeline = readFileSync(
    join(paths.directory, 'timeline.jsonl'),
    'utf8',
  );
  expect(
    readFileSync(join(paths.directory, 'findings.json'), 'utf8'),
  ).toContain('candidate_regression');
  expect(summary).toContain('completed');
  expect(timeline).toContain('heartbeat');
  expect(timeline).not.toContain('private offset');
  expect(existsSync(join(paths.directory, 'jobs', '1-1.json'))).toBe(true);
  expect(
    calls.every(
      (args) =>
        args.includes('--network') &&
        args.includes('none') &&
        args.includes('1000:1000') &&
        args.includes('--outputFile=/out/report.json'),
    ),
  ).toBe(true);
});

it('accepts a valid permutation, resets to deterministic order on invalid JSON, and never exceeds the call budget', async () => {
  const settings = configSchema.parse({
    ...config,
    budget: { ...config.budget, calls: 2 },
  });
  store.create(id, settings);
  store.seed(id, 'A', matrix('A', zones, [baseImage]), zones);
  const run = vi
    .fn<Planner>()
    .mockResolvedValueOnce({ tokens: 100, text: '{"order":[4,3,2,1]}' })
    .mockResolvedValueOnce({ tokens: 200, text: 'garbage' });
  const planner = new NightPlanner(store, id, settings, run);
  at += 60_000;
  await planner.reorder();
  expect(store.queued(id).map((job) => job.id)).toEqual([4, 3, 2, 1]);
  at += 60_000;
  await planner.reorder();
  expect(store.queued(id).map((job) => job.id)).toEqual([1, 2, 3, 4]);
  at += 60_000;
  await planner.reorder();
  expect(run).toHaveBeenCalledTimes(2);
  expect(store.night(id)).toMatchObject({ tokens: 300, budget_stop: 'calls' });
});

it('charges reported usage even on a provider limit and disables all headless tools', async () => {
  const omega = vi
    .spyOn(LocalSandbox.prototype, 'run')
    .mockImplementation(async (command) => {
      const resultPath = command.args?.[5] ?? '';
      expect(command.args).toEqual(
        expect.arrayContaining([
          '--prompt',
          '-',
          '--prompt-permission-mode',
          'fail-on-ask',
          '--deny-tool',
          '*',
          '--ephemeral',
        ]),
      );
      expect(command.cwd).toBe('evidence');
      expect(
        readFileSync(
          join(dirname(resultPath), 'evidence', 'bundle.json'),
          'utf8',
        ),
      ).toBe('{"readOnly":true}');
      return mockResult(command, {
        outcome: { status: 'failed', reason: 'rate_limit' },
        exit_code: 1,
        usage: { session: { input_tokens: 180 } },
      });
    });
  expect(
    await tirionPlanner('Fixture prompt', { readOnly: true }, 10_000),
  ).toEqual({ tokens: 180, reason: 'provider limit' });
  expect(omega).toHaveBeenCalledOnce();
});

it.each([
  [
    {
      outcome: { status: 'completed' },
      exit_code: 0,
      final_text: '{"order":[1]}',
    },
    { text: '{"order":[1]}', tokens: null },
  ],
  [
    { outcome: { status: 'incomplete' }, exit_code: 1 },
    { reason: 'non-completed Tirion run', tokens: null },
  ],
  [
    { exit_classification: 'cancelled', exit_code: 143 },
    { reason: 'timeout or cancellation', tokens: null },
  ],
])(
  'interprets the terminal Tirion envelope without accepting partial answers',
  async (response, expected) => {
    vi.spyOn(LocalSandbox.prototype, 'run').mockImplementation(
      async (command) => mockResult(command, response),
    );
    expect(await tirionPlanner('Fixture prompt', {}, 10_000)).toEqual(expected);
  },
);

it('runs the pinned inventory and rejects missing cache, bad digests, bad tags and duplicate zones early', async () => {
  const commands = fakeCommands();
  expect(
    await preflight(
      commands,
      config,
      paths.directory,
      paths.mirror,
      paths.scratch,
    ),
  ).toMatchObject({
    mirror: paths.mirror,
    pairs: [
      { version: 'v3.3.0', nodeImage: baseImage, status: 'pending' },
      { version: 'v3.3.1', nodeImage: baseImage, status: 'pending' },
    ],
  });
  expect(await discoverZones(commands, id)).toEqual([...zones].sort());
  const unavailable = vi
    .fn<Command>()
    .mockResolvedValue({ exitCode: 1, stdout: '' });
  await expect(
    preflight(
      unavailable,
      config,
      paths.directory,
      paths.mirror,
      paths.scratch,
    ),
  ).rejects.toThrow('Docker is not reachable');
  expect(() => ensureDisk(paths.directory, 1_000_000)).toThrow(
    'Insufficient free disk',
  );
  await expect(
    preflight(
      commands,
      config,
      paths.directory,
      join(root, 'absent'),
      paths.scratch,
    ),
  ).rejects.toThrow('cache missing');
  const badImage = vi.fn<Command>().mockResolvedValue(ok('[]'));
  expect(
    (
      await preflight(
        badImage,
        config,
        paths.directory,
        paths.mirror,
        paths.scratch,
      )
    ).pairs,
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        status: 'unsupported',
        reason: expect.stringContaining(
          'Could not verify local registry digest',
        ),
      }),
    ]),
  );
  const badTag = vi.fn<Command>((tool, args, timeout) =>
    args[2] === 'rev-parse' && args[4]?.includes('v3.3.0')
      ? Promise.resolve(ok(buggy))
      : commands(tool, args, timeout),
  );
  expect(
    (
      await preflight(
        badTag,
        config,
        paths.directory,
        paths.mirror,
        paths.scratch,
      )
    ).pairs,
  ).toMatchObject([
    {
      status: 'unsupported',
      reason: expect.stringContaining('unexpected commit'),
    },
    { status: 'pending' },
  ]);
  await expect(
    discoverZones(
      vi
        .fn<Command>()
        .mockResolvedValue(ok(JSON.stringify(['Asia/Tokyo', 'Asia/Tokyo']))),
      id,
    ),
  ).rejects.toThrow('invalid time-zone inventory');
});

it('builds missing dependency images and passes their immutable IDs rather than mutable image tags', async () => {
  const baseline = fakeCommands();
  const checked = new Set<string>();
  const run = vi.fn<Command>(async (tool, args, timeout) => {
    if (
      args[0] === 'image' &&
      args[3]?.includes('Config.Labels') &&
      !checked.has(args[4]!)
    ) {
      checked.add(args[4]!);
      return { exitCode: 1, stdout: '' };
    }
    return baseline(tool, args, timeout);
  });
  const image = await preparePair(
    run,
    {
      version: 'v3.3.0',
      sha: replayTarget.versions.buggy.sha,
      node: baseImage,
      nodeImage: baseImage,
    },
    paths.mirror,
    paths.scratch,
    id,
    0,
    config,
  );
  expect(image).toEqual(prepared);
  expect(run.mock.calls.filter(([, args]) => args[0] === 'build')).toHaveLength(
    1,
  );
  store.create(id, config);
  store.seed(id, 'B', matrix('B', zones, [baseImage]), zones);
  const job = store.claim(id)!;
  expect(
    (await executeJob(run, id, job, image, config, paths.scratch)).status,
  ).toBe('pass');
  expect(run).toHaveBeenCalledWith(
    'docker',
    expect.arrayContaining([buggy, '1536m', reportCommand[0]]),
    600_000,
  );
  const broken = vi
    .fn<Command>()
    .mockResolvedValue({ exitCode: null, stdout: '', failure: 'timeout' });
  expect(
    await executeJob(broken, id, job, image, config, paths.scratch),
  ).toEqual({
    ...inconclusive('timeout'),
    container: { exitCode: null, tail: [] },
  });
  expect(
    (await executeJob(broken, id, job, undefined, config, paths.scratch))
      .status,
  ).toBe('inconclusive');
  expect(
    (
      await executeJob(
        vi.fn<Command>().mockResolvedValue(ok()),
        id,
        job,
        image,
        config,
        paths.scratch,
      )
    ).status,
  ).toBe('inconclusive');
});

it('aborts preflight cleanly and exports the cause without launching any test or planner', async () => {
  store.create(id, config);
  const run = vi.fn<Command>().mockResolvedValue({ exitCode: 1, stdout: '' });
  const planner = vi.fn<Planner>();
  const stderr = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation(() => true);
  await runNight(store, id, paths, run, planner);
  expect(stderr).toHaveBeenCalledWith(
    expect.stringContaining('Docker is not reachable'),
  );
  expect(progress(store, id).status).toBe('aborted');
  expect(planner).not.toHaveBeenCalled();
  expect(run).toHaveBeenCalledTimes(1);
});

it('keeps heartbeats ticking while waiting on a long job', async () => {
  vi.useFakeTimers();
  try {
    store.create(
      id,
      configSchema.parse({
        ...config,
        budget: { ...config.budget, calls: 0 },
        stageAZoneLimit: 1,
        stageBZoneLimit: 1,
      }),
    );
    const baseline = fakeCommands();
    let runningHeartbeat = false;
    const run = vi.fn<Command>(async (tool, args, timeout) => {
      if (isJobRun(args) && !runningHeartbeat) {
        at += 5 * 60_000;
        vi.advanceTimersByTime(5 * 60_000);
        runningHeartbeat = [...store.events(id)].some(
          (event) =>
            event.kind === 'heartbeat' &&
            (event.data as { counts: { running: number } }).counts.running ===
              1,
        );
      }
      return baseline(tool, args, timeout);
    });
    await runNight(store, id, paths, run, vi.fn<Planner>());
    expect(runningHeartbeat).toBe(true);
    expect([...store.events(id)]).toContainEqual(
      expect.objectContaining({
        kind: 'prediction',
        data: expect.objectContaining({ status: 'unavailable' }),
      }),
    );
  } finally {
    vi.useRealTimers();
  }
});

it('resumes manually without losing its queue, and an intentional stop leaves work recoverable', async () => {
  store.create(id, config);
  store.seed(id, 'A', matrix('A', zones, [baseImage]), zones);
  const old = store.claim(id)!;
  const abort = new AbortController();
  const launch = vi.fn(async () => {
    expect(store.claim(id)).toMatchObject({ id: old.id, attempts: 2 });
    abort.abort();
    return { code: null, signal: 'SIGTERM' as const };
  });
  expect(
    await supervise({
      store,
      id,
      paths,
      command: fakeCommands(),
      launch,
      maxRestarts: 1,
      signal: abort.signal,
      resume: true,
    }),
  ).toBe(130);
  expect(store.running(id)).toHaveLength(1);
  expect([...store.events(id)].map((event) => event.kind)).toContain(
    'supervisor_stop',
  );
});

it('defaults to home scratch and rejects outside paths and symlink escapes before Docker', async () => {
  expect(configSchema.parse({}).minFreeGb).toBe(3);
  expect(nightScratch(undefined, id)).toBe(
    join(root, '.greenwitness/night-scratch', id),
  );
  expect(nightScratch('~/custom', id)).toBe(join(root, 'custom', id));
  const outside = `${root}-sibling`;
  const run = fakeCommands();
  await expect(
    preflight(run, config, paths.directory, paths.mirror, outside),
  ).rejects.toThrow('under your home');
  expect(existsSync(outside)).toBe(false);
  const link = join(root, 'escape');
  symlinkSync(dirname(root), link);
  expect(() => nightScratch(link, id)).toThrow('under your home');
  expect(run).not.toHaveBeenCalled();
});

it('tests the identical offline output mount before jobs and restores 0700 before removal', async () => {
  store.create(id, config);
  const baseline = fakeCommands();
  const mounts = new Map<string, string>();
  const run = vi.fn<Command>(async (tool, args, timeout) => {
    if (args[0] === 'run' && (isCanary(args) || isJobRun(args))) {
      const output = outputMount(args);
      expect(statSync(output).mode & 0o777).toBe(0o777);
      mounts.set(args[args.indexOf('--name') + 1]!, output);
    }
    const output = mounts.get(args[3] ?? '');
    if (args[0] === 'container' && output)
      expect(statSync(output).mode & 0o777).toBe(0o700);
    return baseline(tool, args, timeout);
  });
  await runNight(
    store,
    id,
    paths,
    run,
    vi.fn<Planner>().mockResolvedValue({ tokens: 0 }),
  );
  const runs = run.mock.calls
    .map(([, args]) => args)
    .filter((args) => args[0] === 'run');
  expect(isCanary(runs[0]!)).toBe(true);
  const job = runs.find((args) => isJobRun(args))!;
  for (const args of [runs[0]!, job]) {
    expect(args[args.indexOf('--network') + 1]).toBe('none');
    expect(args[args.indexOf('--user') + 1]).toBe('1000:1000');
    expect(args[args.indexOf('--mount') + 1]).toBe(
      `type=bind,source=${outputMount(args)},target=/out`,
    );
  }
  expect([...mounts.values()].every((path) => !existsSync(path))).toBe(true);
});

it.each([0, 1])(
  'aborts before jobs if the output canary produces no host file (exit %i)',
  async (exitCode) => {
    store.create(id, config);
    const baseline = fakeCommands();
    const run = vi.fn<Command>((tool, args, timeout) =>
      args[0] === 'run' && isCanary(args)
        ? Promise.resolve({ exitCode, stdout: '' })
        : baseline(tool, args, timeout),
    );
    const planner = vi.fn<Planner>();
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await runNight(store, id, paths, run, planner);
    expect(store.night(id).status).toBe('aborted');
    expect([...store.events(id)].at(-1)?.data).toMatchObject({
      reason: expect.stringContaining('output mount canary failed'),
    });
    expect(run.mock.calls.filter(([, args]) => args[0] === 'run')).toHaveLength(
      1,
    );
    expect(planner).not.toHaveBeenCalled();
  },
);

it('mounts a fresh output directory for both Vitest canary stages across three pairs', async () => {
  const settings = configSchema.parse({
    ...config,
    versions: [
      ...config.versions,
      { ...replayTarget.versions.fixed, tag: 'v3.3.2' },
    ],
  });
  store.create(id, settings);
  const baseline = fakeCommands();
  const mounts: string[] = [];
  const stages: boolean[] = [];
  const run = vi.fn<Command>((tool, args, timeout) => {
    if (args[0] === 'run' && args.includes('TZ=Etc/UTC')) {
      const output = outputMount(args);
      expect(dirname(output)).toBe(paths.scratch);
      expect(statSync(output).mode & 0o777).toBe(0o777);
      expect(mounts).not.toContain(output);
      expect(mounts.some((path) => existsSync(path))).toBe(false);
      mounts.push(output);
      stages.push(args.includes(replayTarget.testFile));
    }
    const last = mounts.at(-1);
    if (args[0] === 'container' && last && existsSync(last))
      expect(statSync(last).mode & 0o777).toBe(0o700);
    return baseline(tool, args, timeout);
  });
  await runNight(
    store,
    id,
    paths,
    run,
    vi.fn<Planner>().mockResolvedValue({ tokens: 0 }),
  );
  expect(store.pairs(id)?.map(({ status }) => status)).toEqual([
    'supported',
    'supported',
    'supported',
  ]);
  expect(stages).toEqual([true, false, true, false, true, false]);
  expect(mounts.some((path) => existsSync(path))).toBe(false);
});

it.each(['canary-', 'vitest-canary-'])(
  'reports a missing %s output directory before launching Docker',
  async (prefix) => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const run = fakeCommands();
    const outputs: string[] = [];
    await vi.mocked(chmodSync).withImplementation(
      (path, mode) => {
        fs.chmodSync(path, mode);
        if (
          mode === 0o777 &&
          typeof path === 'string' &&
          basename(path).startsWith(prefix)
        ) {
          outputs.push(path);
          rmSync(path, { recursive: true });
        }
      },
      async () => {
        const check = preflight(
          run,
          config,
          paths.directory,
          paths.mirror,
          paths.scratch,
        );
        const canary =
          prefix === 'canary-'
            ? check
            : check.then(({ mirror, pairs }) =>
                preparePair(
                  run,
                  pairs[0]!,
                  mirror,
                  paths.scratch,
                  id,
                  0,
                  config,
                ),
              );
        await expect(canary).rejects.toThrow(
          /^Docker output directory missing before run\.$/u,
        );
      },
    );
    expect(outputs).toHaveLength(1);
    expect(
      run.mock.calls.some(([, args]) =>
        args.some((arg) => arg.includes(`source=${outputs[0]},`)),
      ),
    ).toBe(false);
  },
);

it.each([undefined, '{malformed'])(
  'records a sanitized 40-line tail and exit code for report %s',
  async (report) => {
    store.create(id, config);
    store.seed(id, 'A', matrix('A', zones, [baseImage]), zones);
    const job = store.claim(id)!;
    const run = vi.fn<Command>(async (_tool, args) => {
      if (args[0] !== 'run') return ok();
      if (report) writeFileSync(join(outputMount(args), 'report.json'), report);
      return {
        exitCode: 7,
        stdout: 'not the combined tail',
        outputTail: [
          ...Array.from({ length: 44 }, (_, index) => `line ${index}`),
          `\u001B[31mEACCES at ${paths.scratch}: TOKEN=private-value\u001B[0m`,
        ].join('\n'),
      };
    });
    const result = await executeJob(
      run,
      id,
      job,
      prepared,
      config,
      paths.scratch,
    );
    expect(result).toMatchObject({
      status: 'inconclusive',
      diagnostics: [expect.stringContaining(report ? 'invalid' : 'Missing')],
      container: { exitCode: 7 },
    });
    expect(result.container?.tail).toHaveLength(40);
    expect(result.container?.tail[0]).toBe('line 5');
    expect(result.container?.tail.at(-1)).toBe(
      'EACCES at [path]: TOKEN=[redacted]',
    );
  },
);

it('refunds matching failures, backs off with timestamps, then stops after four pauses', async () => {
  store.create(id, config);
  const baseline = fakeCommands();
  let launches = 0;
  const run = vi.fn<Command>(async (tool, args, timeout) =>
    isJobRun(args)
      ? { exitCode: 1, stdout: `EACCES /out/report.json (${++launches}ms)` }
      : baseline(tool, args, timeout),
  );
  const wait = vi.fn(async (ms: number) => {
    const event = [...store.events(id)].at(-1)!;
    expect(event).toMatchObject({
      kind: 'systemic_pause',
      at: new Date(at).toISOString(),
      data: { delayMs: ms },
    });
    expect(store.counts(id)).toMatchObject({
      queued: 8,
      quarantined: 0,
      running: 0,
    });
    expect(store.queued(id).every((job) => job.attempts === 0)).toBe(true);
    expect(
      readFileSync(join(paths.directory, 'timeline.jsonl'), 'utf8'),
    ).toContain('systemic_pause');
    at += ms;
  });
  await runNight(
    store,
    id,
    paths,
    run,
    vi.fn<Planner>().mockResolvedValue({ tokens: 0 }),
    { wait },
  );
  expect(launches).toBe(20);
  expect(wait.mock.calls.flat()).toEqual(
    [5, 10, 20, 20].map((n) => n * 60_000),
  );
  expect(store.night(id).status).toBe('systemic_failure');
  const events = [...store.events(id)];
  expect(events.at(-1)?.data).toMatchObject({
    reason: expect.stringContaining('four pauses'),
  });
  const artifacts = events.flatMap((event) =>
    event.kind === 'job_end'
      ? [(event.data as { resultPath: string }).resultPath]
      : [],
  );
  expect(new Set(artifacts).size).toBe(20);
  for (const path of artifacts)
    expect(existsSync(join(paths.directory, path))).toBe(true);
});

it('resets backoff on a conclusive job', async () => {
  store.create(id, config);
  const baseline = fakeCommands();
  let launches = 0;
  const run = vi.fn<Command>(async (tool, args, timeout) => {
    if (isJobRun(args)) {
      launches++;
      if (launches <= 11 && launches !== 6)
        return { exitCode: 1, stdout: 'same cause' };
    }
    return baseline(tool, args, timeout);
  });
  const wait = vi.fn(async (ms: number) => {
    at += ms;
  });
  await runNight(
    store,
    id,
    paths,
    run,
    vi.fn<Planner>().mockResolvedValue({ tokens: 0 }),
    { wait },
  );
  expect(wait.mock.calls.flat()).toEqual([300_000, 300_000]);
  expect(store.night(id).status).toBe('completed');
});

it('counts only consecutive failures with the same signature, not just the same exit code', async () => {
  store.create(id, config);
  const baseline = fakeCommands();
  let launches = 0;
  const run = vi.fn<Command>((tool, args, timeout) =>
    isJobRun(args)
      ? Promise.resolve({
          exitCode: 1,
          stdout: ++launches % 2 ? 'permission denied' : 'reporter crashed',
        })
      : baseline(tool, args, timeout),
  );
  const wait = vi.fn();
  await runNight(
    store,
    id,
    paths,
    run,
    vi.fn<Planner>().mockResolvedValue({ tokens: 0 }),
    { wait },
  );
  expect(launches).toBe(16);
  expect(wait).not.toHaveBeenCalled();
  expect(store.counts(id).quarantined).toBe(8);
  expect(store.night(id).status).toBe('completed');
});

it('resumes a recorded systemic pause without forgetting its deadline', async () => {
  store.create(id, config);
  const baseline = fakeCommands();
  const broken = vi.fn<Command>((tool, args, timeout) =>
    isJobRun(args)
      ? Promise.resolve({ exitCode: 1, stdout: 'permission denied' })
      : baseline(tool, args, timeout),
  );
  const planner = vi.fn<Planner>().mockResolvedValue({ tokens: 0 });
  await expect(
    runNight(store, id, paths, broken, planner, {
      wait: async () => {
        throw new Error('worker interrupted');
      },
    }),
  ).rejects.toThrow('worker interrupted');
  const pause = store.pendingSystemicPause(id)!;
  expect(pause).toMatchObject({ number: 1, delayMs: 300_000 });
  expect(store.restart(id, 'worker interrupted', 1)).toBe(true);
  at += 60_000;
  const wait = vi.fn(async (ms: number) => {
    at += ms;
  });
  await runNight(store, id, paths, baseline, planner, { wait });
  expect(wait).toHaveBeenCalledExactlyOnceWith(240_000);
  expect(store.night(id).status).toBe('completed');
});

it.each([true, false])(
  'rechecks both filesystems after a disk pause (recovers: %s)',
  async (recovers) => {
    const settings = configSchema.parse({ ...config, minFreeGb: 2 });
    store.create(id, settings);
    const run = fakeCommands();
    let low = true;
    const checkDisk = vi.fn((path: string) => {
      if (path === paths.scratch && low)
        throw new PreflightError('Insufficient free disk: need 2 GiB.');
    });
    const wait = vi.fn(async () => {
      expect(run.mock.calls.some(([, args]) => isJobRun(args))).toBe(false);
      expect(store.counts(id).running).toBe(0);
      low = !recovers;
    });
    await runNight(
      store,
      id,
      paths,
      run,
      vi.fn<Planner>().mockResolvedValue({ tokens: 0 }),
      { checkDisk, wait },
    );
    expect(wait).toHaveBeenCalledExactlyOnceWith(300_000);
    for (const path of [paths.directory, paths.scratch])
      expect(checkDisk).toHaveBeenCalledWith(path, 2);
    expect([...store.events(id)]).toContainEqual(
      expect.objectContaining({
        kind: 'disk_pause',
        at: new Date(at).toISOString(),
      }),
    );
    expect(store.night(id).status).toBe(recovers ? 'completed' : 'disk_low');
    if (!recovers) {
      expect(store.queued(id).every((job) => job.attempts === 0)).toBe(true);
      expect([...store.events(id)].at(-1)?.data).toMatchObject({
        reason: expect.stringContaining('remained below'),
      });
    }
  },
);

it('upgrades an existing SQLite night without losing child jobs or events', () => {
  const path = join(root, 'legacy.sqlite');
  const old = new DatabaseSync(path);
  old.exec(
    nightMigration
      .replace(",'systemic_failure','disk_low'", '')
      .replace(',\u0027not_run\u0027', '')
      .replace(
        'version TEXT NOT NULL,',
        "version TEXT NOT NULL CHECK(version IN ('buggy','fixed')),",
      ),
  );
  old
    .prepare(
      "INSERT INTO night_runs (id,config_hash,config,started_at,status) VALUES (?, '', '{}', 0, 'running')",
    )
    .run(id);
  old
    .prepare(
      "INSERT INTO night_events(night_id,at,kind,data) VALUES (?,0,'heartbeat','{}')",
    )
    .run(id);
  old
    .prepare(
      "INSERT INTO night_jobs(night_id,stage,target,version,tag,kind,environment,repeat,status) VALUES (?,'A','target','buggy','tag','targeted','{}',0,'queued')",
    )
    .run(id);
  old.close();
  const upgraded = new NightStore(path);
  try {
    upgraded.terminal(id, 'disk_low');
    expect(upgraded.night(id).status).toBe('disk_low');
    expect(upgraded.counts(id).queued).toBe(1);
    expect([...upgraded.events(id)].map(({ kind }) => kind)).toEqual([
      'heartbeat',
      'night_end',
    ]);
    expect(upgraded.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    upgraded.close();
  }
});

it('runs the twelve-pair dry matrix with verified Node digests, fetches missing tags, and isolates pair failures', async () => {
  const readConfig = (file: string) =>
    configSchema.parse(
      JSON.parse(
        readFileSync(new URL(`../config/${file}`, import.meta.url), 'utf8'),
      ) as unknown,
    );
  const night = readConfig('night.json');
  const dry = readConfig('night-dryrun.json');
  const settings = { ...dry, minFreeGb: 0.25 };
  const specs = requestedPairs(settings);
  expect(specs).toEqual(requestedPairs(night));
  const nodes = [
    `node:20.11.0-bookworm-slim@${replayTarget.expectedImageDigest}`,
    'node:18.19.0-bookworm-slim',
    'node:22-bookworm-slim',
  ];
  const versions = ['v3.3.0', 'v3.3.1', 'v3.6.0', 'v3.0.0'];
  expect(specs).toHaveLength(12);
  expect(specs.map(({ version, node }) => [version, node])).toEqual(
    expect.arrayContaining(
      versions.flatMap((version) => nodes.map((node) => [version, node])),
    ),
  );
  expect(night).toMatchObject({
    suite: { memoryMb: 1536 },
    minFreeGb: 3,
    budget: { wallMs: 50_400_000, calls: 40, tokens: 4_000_000 },
  });
  expect(dry).toMatchObject({
    stageAZoneLimit: 2,
    stageBZoneLimit: 2,
    plannerEveryMinutes: 3,
  });
  store.create(id, settings);
  const imageDigests = new Map(
    settings.nodeImages.map((node, index) => [
      node,
      node.split('@')[1] ?? `sha256:${String(index + 3).repeat(64)}`,
    ]),
  );
  const imageId = (index: number) =>
    `sha256:${String(index + 1).padStart(64, '0')}`;
  const imageFor = (version: string, node: string) =>
    imageId(
      specs.findIndex((pair) => pair.version === version && pair.node === node),
    );
  const flakyImage = imageFor('v3.3.1', nodes[0]!);
  const noReporterImage = imageFor('v3.6.0', nodes[1]!);
  const fallbackImage = imageFor('v3.6.0', nodes[2]!);
  const built = new Map<string, string>();
  let fetched = false;
  let flakySuiteAttempts = 0;
  const run = vi.fn<Command>(async (tool, args) => {
    if (tool === 'git') {
      if (args[2] === 'fetch') {
        fetched = true;
        expect(args).toContain('refs/tags/v3.6.0:refs/tags/v3.6.0');
      }
      if (args[2] === 'rev-parse') {
        const spec = specs.find(
          ({ version }) => args[4] === `refs/tags/${version}^{commit}`,
        )!;
        return spec.version === 'v3.6.0' && !fetched
          ? { exitCode: 1, stdout: '' }
          : ok(spec.sha);
      }
      if (args[2] === 'ls-tree')
        return ok(
          `${specs.some(({ version, sha }) => version === 'v3.6.0' && sha === args[4]) ? 'pnpm-lock.yaml' : 'package-lock.json'}\nvitest.ci.config.ts`,
        );
      if (args[2] === 'archive')
        expect(specs.some(({ sha }) => sha === args.at(-1))).toBe(true);
      return ok();
    }
    if (args[0] === 'image') {
      if (args[3]?.includes('RepoDigests')) {
        const ref = args[4]!;
        return ok(
          JSON.stringify([
            `node@${ref.split('@')[1] ?? imageDigests.get(ref)}`,
          ]),
        );
      }
      const result = built.get(args[4]!);
      return result ? ok(result) : { exitCode: 1, stdout: '' };
    }
    if (args[0] === 'build') {
      const name = args[args.indexOf('--tag') + 1]!;
      const index = Number(name.split('-').at(-2));
      const input = args[args.indexOf('--label') + 1]!.split('=')[1]!;
      expect(args[args.indexOf('--build-arg') + 1]).toContain('@sha256:');
      at += 180_000;
      const recipe = readFileSync(join(args.at(-1)!, 'Dockerfile'), 'utf8');
      const version = specs[index]?.version;
      expect(recipe).toContain(
        version === 'v3.6.0'
          ? 'corepack pnpm install --frozen-lockfile'
          : 'npm ci',
      );
      if (version === 'v3.0.0')
        return { exitCode: 1, stdout: 'locked dependency unsupported' };
      built.set(name, `${imageId(index)} ${input}`);
    }
    if (args[0] === 'run') {
      expect(args[args.indexOf('--network') + 1]).toBe('none');
      if (isCanary(args))
        writeFileSync(
          join(outputMount(args), 'report.json'),
          'greenwitness-output-ok',
        );
      else if (args.includes('-p')) return ok('3.0.0');
      else if (args.includes('node')) return ok(JSON.stringify(zones));
      else {
        expect(args).toContain('--maxWorkers=2');
        if (
          args.includes(noReporterImage) ||
          (args.includes(fallbackImage) && !args.includes('--config'))
        )
          return { exitCode: 1, stdout: 'cannot run config' };
        const failed =
          args.includes(flakyImage) &&
          args.includes('TZ=Asia/Tokyo') &&
          !args.includes(replayTarget.testFile) &&
          ++flakySuiteAttempts !== 2;
        writeFileSync(
          join(outputMount(args), 'report.json'),
          JSON.stringify({
            success: !failed,
            testResults: [
              {
                name: `/home/node/replay/${replayTarget.testFile}`,
                status: failed ? 'failed' : 'passed',
                assertionResults: [],
              },
            ],
          }),
        );
        return { exitCode: Number(failed), stdout: '' };
      }
    }
    return ok();
  });
  const planner = vi.fn<Planner>().mockResolvedValue({ tokens: 1 });
  await runNight(store, id, paths, run, planner);
  expect(store.night(id).status).toBe('completed');
  expect(planner.mock.calls.length).toBeGreaterThan(3);
  const commands = run.mock.calls.map(([, args]) => args);
  expect(commands.filter((args) => args[2] === 'fetch')).toHaveLength(1);
  expect(commands.filter((args) => args[0] === 'pull')).toHaveLength(2);
  expect(commands.filter((args) => args[0] === 'build')).toHaveLength(12);
  const jobs = commands.filter(isJobRun);
  expect(jobs).toHaveLength(34);
  const order = jobs.map((args) => args.find((arg) => /^sha256:/u.test(arg)));
  const supportedImages = specs
    .map(({ version }, index) => ({ version, image: imageId(index) }))
    .filter(
      ({ version, image }) => version !== 'v3.0.0' && image !== noReporterImage,
    )
    .map(({ image }) => image);
  expect([...new Set(order)]).toEqual(supportedImages);
  for (const image of new Set(order)) {
    const group = jobs.filter((args) => args.includes(image!));
    expect(group.map((args) => args.includes(replayTarget.testFile))).toEqual([
      true,
      true,
      ...Array<boolean>(image === flakyImage ? 4 : 2).fill(false),
    ]);
  }
  const findings = JSON.parse(
    readFileSync(join(paths.directory, 'findings.json'), 'utf8'),
  ) as { coverage: unknown[] };
  expect(findings.coverage).toHaveLength(12);
  expect(findings).toMatchObject({
    latest: { unverifiedCandidates: 0 },
    findings: [
      {
        file: replayTarget.testFile,
        zone: 'Asia/Tokyo',
        classifications: ['candidate_regression', 'brittle_or_drift', 'flaky'],
        failures: [{ version: 'v3.3.1', stage: 'B', confirmation: 'flaky' }],
      },
    ],
  });
  expect(findings.coverage).toContainEqual(
    expect.objectContaining({
      version: 'v3.0.0',
      status: 'unsupported',
      reason: expect.stringContaining('locked dependency unsupported'),
      coverage: expect.objectContaining({
        B: { planned: 2, conclusive: 0, inconclusive: 0, notRun: 2 },
      }),
    }),
  );
  expect(findings.coverage).toContainEqual(
    expect.objectContaining({
      version: 'v3.6.0',
      node: nodes[1],
      status: 'unsupported',
      reason: expect.stringContaining('Vitest JSON canary failed'),
    }),
  );
  expect(findings.coverage).toContainEqual(
    expect.objectContaining({
      version: 'v3.6.0',
      node: nodes[2],
      status: 'supported',
      command: expect.arrayContaining(['--config', 'vitest.ci.config.ts']),
    }),
  );
  expect(findings.coverage).toContainEqual(
    expect.objectContaining({
      version: 'v3.6.0',
      node: 'node:22-bookworm-slim',
      nodeImage: `node:22-bookworm-slim@sha256:${'5'.repeat(64)}`,
      status: 'supported',
    }),
  );
  run.mockClear();
  await preflight(
    run,
    settings,
    paths.directory,
    paths.mirror,
    paths.scratch,
    store.pairs(id),
  );
  expect(
    run.mock.calls.some(
      ([, args]) => args[0] === 'pull' || args[2] === 'fetch',
    ),
  ).toBe(false);
});

it('caps an in-flight test at the wall deadline, cleans it up, and reports not-run coverage as normal completion', async () => {
  const settings = configSchema.parse({
    ...config,
    budget: { ...config.budget, wallMs: 20_000 },
  });
  store.create(id, settings);
  const baseline = fakeCommands();
  let jobCalls = 0;
  const run = vi.fn<Command>(async (tool, args, timeout) => {
    if (isJobRun(args)) {
      jobCalls++;
      if (jobCalls === 1) at += 5_000;
      else {
        expect(timeout).toBe(15_000);
        at += timeout;
        return { exitCode: null, stdout: '', failure: 'deadline reached' };
      }
    }
    return baseline(tool, args, timeout);
  });
  await runNight(
    store,
    id,
    paths,
    run,
    vi.fn<Planner>().mockResolvedValue({ tokens: 0 }),
  );
  expect(jobCalls).toBe(2);
  expect(progress(store, id)).toMatchObject({
    status: 'completed',
    completionReason: 'budget_exhausted',
    counts: { done: 1, not_run: 7, queued: 0, running: 0 },
  });
  expect(run).toHaveBeenCalledWith(
    'docker',
    ['container', 'rm', '-f', `gw-night-${id}-2-1`],
    15_000,
  );
  const findings = JSON.parse(
    readFileSync(join(paths.directory, 'findings.json'), 'utf8'),
  ) as unknown;
  expect(findings).toMatchObject({
    completionReason: 'budget_exhausted',
    coverage: [
      {
        version: 'v3.3.0',
        coverage: {
          A: { planned: 2, conclusive: 1, notRun: 1 },
          B: { planned: 2, conclusive: 0, notRun: 2 },
        },
      },
      {
        version: 'v3.3.1',
        coverage: {
          A: { planned: 2, conclusive: 0, notRun: 2 },
          B: { planned: 2, conclusive: 0, notRun: 2 },
        },
      },
    ],
  });
});

it('exports pending pair coverage without launching preflight when the wall clock already expired', async () => {
  store.create(id, config);
  at += config.budget.wallMs;
  const run = vi.fn<Command>();
  await runNight(store, id, paths, run, vi.fn<Planner>());
  expect(run).not.toHaveBeenCalled();
  expect(
    JSON.parse(
      readFileSync(join(paths.directory, 'findings.json'), 'utf8'),
    ) as unknown,
  ).toMatchObject({
    completionReason: 'budget_exhausted',
    zoneInventoryAvailable: false,
    coverage: [{ status: 'pending' }, { status: 'pending' }],
  });
});

it('charges unreported planner usage only after a call, continues until the token cap, and ignores job throughput', async () => {
  const settings = configSchema.parse({
    ...config,
    budget: { ...config.budget, tokens: 200_000 },
  });
  store.create(id, settings);
  store.seed(id, 'A', matrix('A', zones, [baseImage]), zones);
  const plan = vi.fn<Planner>().mockResolvedValue({ tokens: null });
  const planner = new NightPlanner(store, id, settings, plan);
  store.finish(id, store.claim(id)!, pass, 'result.json');
  await planner.reorder();
  expect(plan).not.toHaveBeenCalled();
  at += 60_000;
  await planner.reorder();
  expect(store.night(id)).toMatchObject({
    tokens: 100_000,
    unknown: 1,
    budget_stop: null,
  });
  at += 60_000;
  await planner.reorder();
  expect(store.night(id)).toMatchObject({
    tokens: 200_000,
    unknown: 2,
    budget_stop: 'tokens',
  });
  at += 60_000;
  await planner.reorder();
  expect(plan).toHaveBeenCalledTimes(2);
});

it('reports CLI status without calling Docker or Tirion and rejects mixed options', async () => {
  mkdirSync(join(root, '.local'), { mode: 0o700 });
  const local = new NightStore(join(root, '.local', 'experiments.sqlite'));
  local.create(id, config);
  local.close();
  const output = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation(() => true);
  expect(await nightCli(['--status', id], root)).toBe(0);
  expect(output).toHaveBeenCalledWith(
    expect.stringContaining('"status": "running"'),
  );
  await expect(
    nightCli(['--status', id, '--resume', id], root),
  ).rejects.toThrow('Usage:');
  await expect(nightCli(['--status', '../wrong'], root)).rejects.toThrow(
    'Invalid night ID',
  );
});
