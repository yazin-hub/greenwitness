import { LocalSandbox } from '@future-agi/omega-core';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { progress } from '../src/night/artifacts.js';
import { nightCli } from '../src/night/cli.js';
import { baseImage, configSchema } from '../src/night/config.js';
import {
  discoverZones,
  ensureDisk,
  executeJob,
  preflight,
  prepareImages,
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
import { NightStore } from '../src/storage/night-store.js';
import { mockResult } from './fixtures/tirion-replay.js';

const id = '1'.repeat(32);
const zones = ['Asia/Tokyo', 'Africa/Abidjan'];
const buggy = `sha256:${'1'.repeat(64)}`;
const fixed = `sha256:${'2'.repeat(64)}`;
const config = configSchema.parse({
  minFreeGb: 0.25,
  plannerEveryJobs: 1,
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
});

function fakeCommands() {
  return vi.fn<Command>(async (tool, args) => {
    if (tool === 'git') {
      if (args[2] === 'rev-parse')
        return ok(
          args[3]?.includes('v3.3.0')
            ? replayTarget.versions.buggy.sha
            : replayTarget.versions.fixed.sha,
        );
      if (args[2] === 'show') return ok('cached evidence');
      return ok();
    }
    if (args[0] === 'image' && args[1] === 'inspect') {
      if (args[3]?.includes('RepoDigests'))
        return ok(JSON.stringify([args[4]]));
      const version = args[4]?.endsWith('buggy') ? 'buggy' : 'fixed';
      return ok(
        `${version === 'buggy' ? buggy : fixed} ${baseImage}:${replayTarget.versions[version].sha}`,
      );
    }
    if (args[0] === 'run') {
      if (args.includes('node')) return ok(JSON.stringify(zones));
      const mount = args.find((arg) => arg.startsWith('type=bind,'));
      const path = mount?.split('source=')[1]?.split(',target=')[0];
      if (!path) throw new Error('Missing mock mount');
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
  const run = fakeCommands();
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
      kind: 'budget',
      data: { reason: 'unreported usage' },
    }),
  );
  const calls = run.mock.calls
    .map(([, args]) => args)
    .filter((args) => args.includes('vitest'));
  expect(calls).toHaveLength(10);
  expect(calls[6]).toContain('TZ=Asia/Tokyo');
  expect(calls[6]).not.toContain(replayTarget.testFile);
  const summary = readFileSync(join(paths.directory, 'summary.json'), 'utf8');
  const timeline = readFileSync(
    join(paths.directory, 'timeline.jsonl'),
    'utf8',
  );
  expect(summary).toContain('candidate_regression');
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
    await preflight(commands, config, paths.directory, paths.mirror),
  ).toEqual({ mirror: paths.mirror, images: [baseImage] });
  expect(await discoverZones(commands, id)).toEqual([...zones].sort());
  const unavailable = vi
    .fn<Command>()
    .mockResolvedValue({ exitCode: 1, stdout: '' });
  await expect(
    preflight(unavailable, config, paths.directory, paths.mirror),
  ).rejects.toThrow('Docker is not reachable');
  expect(() => ensureDisk(paths.directory, 1_000_000)).toThrow(
    'Insufficient free disk',
  );
  await expect(
    preflight(commands, config, paths.directory, join(root, 'absent')),
  ).rejects.toThrow('cache missing');
  const badImage = vi
    .fn<Command>()
    .mockResolvedValueOnce(ok())
    .mockResolvedValueOnce(ok('[]'));
  await expect(
    preflight(badImage, config, paths.directory, paths.mirror),
  ).rejects.toThrow('Could not verify local registry digest');
  const badTag = vi
    .fn<Command>()
    .mockResolvedValueOnce(ok())
    .mockResolvedValueOnce(ok(JSON.stringify([baseImage])))
    .mockResolvedValueOnce(ok(buggy));
  await expect(
    preflight(badTag, config, paths.directory, paths.mirror),
  ).rejects.toThrow('unexpected commit');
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
  const images = await prepareImages(
    run,
    [baseImage],
    paths.mirror,
    paths.scratch,
    id,
    config,
  );
  expect(images.get(baseImage)).toEqual({ buggy, fixed });
  expect(run.mock.calls.filter(([, args]) => args[0] === 'build')).toHaveLength(
    2,
  );
  store.create(id, config);
  store.seed(id, 'B', matrix('B', zones, [baseImage]), zones);
  const job = store.claim(id)!;
  expect(
    (await executeJob(run, id, job, images, config, paths.scratch)).status,
  ).toBe('pass');
  expect(run).toHaveBeenCalledWith(
    'docker',
    expect.arrayContaining([buggy, '4096m', '--no-install']),
    600_000,
  );
  const broken = vi
    .fn<Command>()
    .mockResolvedValue({ exitCode: null, stdout: '', failure: 'timeout' });
  expect(
    await executeJob(broken, id, job, images, config, paths.scratch),
  ).toEqual(inconclusive('timeout'));
  expect(
    (await executeJob(broken, id, job, new Map(), config, paths.scratch))
      .status,
  ).toBe('inconclusive');
  expect(
    (
      await executeJob(
        vi.fn<Command>().mockResolvedValue(ok()),
        id,
        job,
        images,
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
      if (args.includes('vitest') && !runningHeartbeat) {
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
