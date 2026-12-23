import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  analyzeCrew,
  analyzeNight,
  buildReport,
  compactJob,
  continuous,
  restartStats,
  sixHours,
  targetFile,
  timeline,
  zoneGrid,
  type NightInput,
} from '../src/reports/calculations.js';
import { reportCli } from '../src/reports/cli.js';
import {
  headline,
  renderHtml,
  renderMarkdown,
  workflow,
} from '../src/reports/render.js';

const start = Date.UTC(2025, 0, 1);
const date = (min: number) => new Date(start + min * 60_000).toISOString();
const event = (seq: number, min: number, kind = 'heartbeat', data = {}) => ({
  at: date(min),
  seq,
  kind,
  data,
});
const node = 'node:20.11.0-slim@sha256:digest';
const job = (id: number, tz: string, status: string, extra = {}) => ({
  job: id,
  attempt: 1,
  stage: 'A',
  version: 'v3.3.0',
  environment: { tz, nodeImage: node },
  outcome: { status, files: [{ file: targetFile, status }] },
  ...extra,
});
const phase = {
  id: 'phase',
  value: {
    decision: { timeZones: ['Africa/Lagos', 'Etc/UTC', 'Asia/Unknown'] },
    replay: {
      target: {
        testFile: targetFile,
        image: node,
        versions: { buggy: { tag: 'v3.3.0' } },
      },
      matrix: ['UTC', 'Africa/Lagos'].map((tz) => ({
        tz,
        version: 'buggy',
        pass: 3,
        fail: 0,
        inconclusive: 0,
        complete: true,
      })),
    },
  },
};

it('splits unattended time at gaps over six minutes and at restart and stop events', () => {
  const events = timeline([
    event(9, 39),
    event(1, 0),
    event(2, 6),
    event(3, 12),
    event(4, 19),
    event(5, 23, 'restart'),
    event(6, 25),
    event(7, 29, 'supervisor_stop'),
    event(8, 33),
    { seq: 10, at: 'invalid' },
    event(11, 44),
    event(12, 40),
  ]);
  expect(continuous(events)).toEqual({
    best: { start, end: start + 720_000, ms: 720_000 },
    last: Date.parse(date(40)),
  });
  const long = Array.from({ length: 61 }, (_, n) => event(n, n * 6));
  expect(continuous(timeline(long)).best?.ms).toBe(sixHours);
  expect(continuous(undefined)).toEqual({ best: undefined, last: undefined });
});

it('counts distinct finished jobs before each restart and only those rerun after it', () => {
  const events = timeline([
    event(1, 0, 'job_end', { job: 1, status: 'done' }),
    event(2, 1, 'job_end', { job: 2, status: 'failed' }),
    event(3, 2, 'restart'),
    event(4, 3, 'job_start', { job: 1 }),
    event(5, 4, 'job_start', { job: 1 }),
    event(6, 5, 'job_end', { job: 2, status: 'done' }),
    event(7, 6, 'restart'),
    event(8, 7, 'job_end', { job: 2, status: 'done' }),
  ]);
  expect(restartStats(events)).toEqual([
    { at: date(2), before: 1, reran: 1 },
    { at: date(6), before: 2, reran: 1 },
  ]);
});

it('uses only the first targeted Node 20 job in each zone, but takes its latest attempt', () => {
  const grid = zoneGrid(
    [
      job(1, 'UTC', 'pass'),
      job(2, 'Europe/Paris', 'inconclusive'),
      job(2, 'Europe/Paris', 'fail', { attempt: 2 }),
      job(30, 'Europe/Paris', 'pass'),
      job(3, 'Asia/Tokyo', 'fail', { repeat: 1 }),
      job(4, 'Europe/Rome', 'fail', { stage: 'B' }),
      job(5, 'Europe/Oslo', 'pass', {
        environment: { tz: 'Europe/Oslo', nodeImage: 'node:18' },
      }),
      job(6, 'Africa/Accra', 'inconclusive'),
      job(7, 'Africa/Abidjan', 'pass', {
        outcome: {
          status: 'pass',
          files: [{ file: 'unrelated', status: 'pass' }],
        },
      }),
      job(8, 'Europe/Paris', 'pass', { version: 'v3.3.1' }),
    ].map(compactJob),
    ['Europe/Rome', 'Asia/Tokyo', 'Europe/Oslo'],
    'v3.3.0',
  );
  expect(grid?.map(({ zone, status }) => [zone, status])).toEqual([
    ['Africa/Abidjan', 'inconclusive'],
    ['Africa/Accra', 'inconclusive'],
    ['Asia/Tokyo', 'not run'],
    ['Europe/Oslo', 'not run'],
    ['Europe/Paris', 'failed'],
    ['Europe/Rome', 'not run'],
    ['UTC', 'passed'],
  ]);
});

it('uses the timeline snapshot for job, planner and pair coverage and retains subsequent artifacts', () => {
  const night: NightInput = {
    id: 'night',
    summary: {
      supportedTimeZones: ['Africa/Lagos', 'America/New_York'],
      counts: { queued: 4, running: 1, not_run: 2, done: 4 },
      startedAt: date(0),
    },
    events: [
      event(1, 0, 'workload_planned', {
        jobs: 6,
        pairs: ['v3.3.0', 'v3.3.1', 'v4.0.0'].map((version) => ({
          version,
          nodeImage: node,
        })),
      }),
      event(2, 1, 'job_end', {
        job: 1,
        status: 'done',
        outcome: 'fail',
        resultPath: 'jobs/1.json',
      }),
      event(3, 2, 'job_end', {
        job: 2,
        status: 'done',
        outcome: 'pass',
        resultPath: 'jobs/2.json',
      }),
      event(4, 3, 'job_end', {
        job: 3,
        status: 'done',
        outcome: 'pass',
        resultPath: 'jobs/3.json',
      }),
      event(5, 4, 'job_end', {
        job: 4,
        status: 'failed',
        outcome: 'inconclusive',
        resultPath: 'jobs/4.json',
      }),
      event(6, 5, 'planner_start'),
      event(7, 5, 'prediction', { status: 'accepted', inputTokens: 1 }),
      event(8, 5, 'planner_start'),
      event(9, 5, 'planner_decision', { status: 'fallback' }),
      event(10, 5, 'planner_start'),
      event(11, 5, 'prediction', { status: 'unavailable', inputTokens: null }),
      event(12, 6, 'quarantine'),
      event(13, 6, 'restart'),
    ],
    jobs: [
      job(1, 'America/New_York', 'fail'),
      job(2, 'Africa/Lagos', 'pass'),
      job(3, 'America/New_York', 'pass', { version: 'v3.3.1' }),
      job(4, 'Africa/Lagos', 'inconclusive', { version: 'v3.3.1' }),
      job(5, 'Asia/Tokyo', 'fail'),
    ].map((value, i) => ({ path: `jobs/${i + 1}.json`, value })),
  };
  const report = buildReport(night, [], [], [phase]);
  expect(report.headline).toEqual({
    utc: 'passed',
    replayControl: true,
    failed: 1,
    tested: 2,
  });
  expect(report.phase.misses).toEqual(['Africa/Lagos']);
  expect(report.representatives).toEqual(['America/New_York']);
  expect(report.main.pairs).toEqual({
    full: 1,
    partial: 1,
    notRun: 1,
    unknown: 0,
  });
  expect(report.main.counts).toEqual({
    done: 4,
    failed: 1,
    infra: 1,
    quarantined: 1,
    restarts: 1,
    pending: 7,
  });
  expect(report.main.planner).toEqual({
    accepted: 1,
    rejected: 1,
    unclassified: 1,
  });
  expect(report.main.outsideTimeline).toBe(1);
  expect(report.main.evidence.jobs?.[0]?.failingFiles).toEqual([targetFile]);
  const html = renderHtml(report);
  expect(html).toContain('same release, Node major and test');
  expect(html).toContain('Finished jobs repeated after restart');
  expect(html).toContain(
    '1 AI-suggested zone did not expose the bug, excluding UTC: Africa/Lagos.',
  );
  expect(renderMarkdown(report)).toContain('Coverage is partial');
});

it('shows missing sources as not available and does not infer elapsed time from a summary', () => {
  const report = buildReport(
    { id: 'missing', summary: { startedAt: date(0), finishedAt: date(360) } },
    [],
    [],
    [],
  );
  expect(report.main.grid).toEqual([undefined, undefined]);
  expect(report.main.best).toBeUndefined();
  expect(report.main.counts.done).toBeUndefined();
  expect(headline(report)).toBe(
    'UTC result: not available. Time-zone tally: not available.',
  );
  expect(renderHtml(report)).not.toMatch(/at least 6 hours unattended/i);
  expect(renderMarkdown(report)).toContain(
    'Needs you\n\nNo published PR was recorded.',
  );
  const events = Array.from({ length: 61 }, (_, n) => event(n, n * 6));
  expect(
    renderHtml(buildReport({ id: 'long', summary: {}, events }, [], [], [])),
  ).toContain('At least 6 hours unattended');
});

it('shows both gates, four zones, changes and duration, and escapes saved text', () => {
  const hostile = `<script>"bad" & 'worse'</script>`;
  const report = buildReport(
    { id: 'test', summary: { status: hostile } },
    [{ id: 'old', summary: { status: 'disk_low', completionReason: hostile } }],
    [
      {
        id: 'aabbccdd-eeee-fff0-1111-222233334444',
        value: {
          status: 'ready_for_human_merge',
          startedAt: date(0),
          reportedAt: date(3),
          issue: { rule: hostile, file: 'test.ts' },
          rounds: [
            {
              diff: `-old\n+${hostile}`,
              witness: {
                passed: true,
                matrix: [
                  { zone: 'UTC', ok: true, passed: 5, failed: 0 },
                  { zone: 'America/New_York', ok: false, passed: 4, failed: 1 },
                ],
              },
              published: { pr: 3 },
              gatekeeper: { outcome: 'passed', github: 'success', sonar: 'OK' },
            },
          ],
        },
      },
      {
        id: 'fedcba98-eeee-fff0-1111-222233334444',
        value: undefined,
        log: [
          { step: 'start', at: date(0), dryRun: true },
          {
            step: 'report',
            phase: 'finished',
            at: date(1),
            status: 'needs_human',
            reason: 'Tirion did not complete',
          },
        ],
      },
    ],
    [],
  );
  const html = renderHtml(report);
  expect(html.match(/<script>/gu)).toHaveLength(1);
  expect(html).toContain(
    '&lt;script&gt;&quot;bad&quot; &amp; &#39;worse&#39;&lt;/script&gt;',
  );
  expect(html).toContain('PR #3 is waiting for a human.');
  expect(html).toContain('SonarQube passed');
  expect(html).toContain('1 of 4 time zones passed');
  expect(html).toContain('UTC: passed (5 passed, 0 failed)');
  expect(html).toContain('America/New_York: failed (4 passed, 1 failed)');
  expect(html).toContain('Asia/Kolkata: not available');
  expect(html).toContain('fedcba98 stopped because Tirion did not complete.');
  expect(html).toContain('Time taken: 0h 3m 0s');
  expect(html).not.toMatch(
    /needs_human|fedcba98-eeee|aabbccdd-eeee|A human merged it/u,
  );
  expect(renderMarkdown(report)).toContain('The Night Crew fixed one issue');
  expect(
    analyzeCrew({
      id: 'dry',
      value: {
        status: 'needs_human',
        dryRun: true,
        rounds: [{ witness: { passed: true } }],
      },
    }).failed,
  ).toBe(false);
});

it('writes both report formats and compact redacted evidence without findings', () => {
  const root = mkdtempSync(join(tmpdir(), 'morning-report-'));
  const write = (path: string, data: string) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  };
  const read = (file: string) => readFileSync(join(root, file), 'utf8');
  const out = vi.fn();
  const err = vi.fn();
  try {
    expect(reportCli(['--night', '../escape'], root, out, err)).toBe(2);
    expect(
      reportCli(['--night', 'test', '--night', 'test'], root, out, err),
    ).toBe(2);
    expect(reportCli(['--night', 'absent'], root, out, err)).toBe(1);
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    git('init', '--quiet');
    git(
      '-c',
      'user.email=test@example.com',
      '-c',
      'user.name=Test',
      'commit',
      '--allow-empty',
      '-m',
      'Fix the issue (#3)',
    );
    git(
      '-c',
      'user.email=test@example.com',
      '-c',
      'user.name=Test',
      'commit',
      '--allow-empty',
      '-m',
      'Not a merge (#4) extra',
    );
    write(
      'runs/nights/test/summary.json',
      JSON.stringify({
        status: 'running',
        completionReason: `stopped in ${homedir()}/private`,
        supportedTimeZones: ['Africa/Accra', 'UTC'],
      }),
    );
    write(
      'runs/nights/test/timeline.jsonl',
      [
        event(1, 0, 'job_end', {
          job: 1,
          outcome: 'pass',
          status: 'done',
          resultPath: 'jobs/1.json',
        }),
        event(2, 1, 'job_end', {
          job: 2,
          outcome: 'fail',
          status: 'done',
          resultPath: 'jobs/2.json',
          reason: '/home/alice/build',
        }),
      ]
        .map((row) => JSON.stringify(row))
        .join('\n'),
    );
    write(
      'runs/nights/test/jobs/1.json',
      JSON.stringify(job(1, 'UTC', 'pass')),
    );
    write(
      'runs/nights/test/jobs/2.json',
      JSON.stringify(job(2, 'Africa/Accra', 'fail')),
    );
    write('runs/sanitized/phase7-phase.json', JSON.stringify(phase.value));
    write(
      'runs/sanitized/nightcrew-crew.jsonl',
      JSON.stringify({
        step: 'report',
        phase: 'finished',
        status: 'nothing_to_do',
      }),
    );
    for (const pr of [3, 4]) {
      write(
        `runs/sanitized/nightcrew-pr${pr}.json`,
        JSON.stringify({
          status: 'ready_for_human_merge',
          rounds: [
            {
              witness: { passed: true },
              published: { pr },
              gatekeeper: { outcome: 'passed' },
            },
          ],
        }),
      );
    }
    expect(
      reportCli(['--night', 'test', '--nightcrew', 'pr4'], root, out, err),
    ).toBe(0);
    expect(read('runs/report/index.html')).toContain(
      'PR #4 is waiting for a human.',
    );
    expect(
      reportCli(
        [
          '--night',
          'test',
          '--earlier',
          'old',
          '--nightcrew',
          'crew',
          '--nightcrew',
          'pr3',
        ],
        root,
        out,
        err,
      ),
    ).toBe(0);
    expect(out).toHaveBeenCalledWith(
      'UTC said green. 1 of 1 time zones said red.',
    );
    const html = read('runs/report/index.html');
    expect(html).toContain('Africa/Accra');
    expect(html).toContain(
      'Nothing. PR #3 passed both gates and a human merged it.',
    );
    expect(html).toContain('A human merged it');
    expect(html).toContain('file is empty, so there’s no link.');
    expect(html).toContain('file was not saved, so there’s no link.');
    expect(html).not.toContain('href="../sanitized/night-old-jobs.jsonl"');
    const links = [...html.matchAll(/href="\.\.\/sanitized\/([^"\s]+)"/gu)];
    expect(links.length).toBeGreaterThan(0);
    for (const [, file] of links)
      expect(
        read(`runs/sanitized/${decodeURIComponent(file!)}`).trim(),
      ).not.toBe('');
    expect(read('runs/report/morning-report.md')).toContain(
      '[Open the full grid](index.html)',
    );
    expect(read('runs/sanitized/night-test-summary.json')).toContain(
      '[path]/private',
    );
    expect(read('runs/sanitized/night-test-timeline.jsonl')).toContain(
      '[home]/build',
    );
    expect(
      read('runs/sanitized/night-test-jobs.jsonl').trim().split('\n'),
    ).toHaveLength(2);
    expect(read('runs/sanitized/night-old-summary.json')).toContain(
      '"jobsAvailable":false',
    );
    write('runs/nights/test/timeline.jsonl', 'invalid');
    expect(reportCli(['--night', 'test'], root, out, err)).toBe(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('shows both panels and zone labels, and chooses only observed failures in preference order', () => {
  const names = [
    'Africa/Casablanca',
    'Europe/London',
    'Europe/Warsaw',
    'America/New_York',
    'Asia/Kolkata',
    'UTC',
    'Europe/<unsafe>',
  ];
  const make = (newYork: string) =>
    buildReport(
      {
        id: 'matrix',
        summary: { supportedTimeZones: names },
        jobs: names.flatMap((zone, index) => [
          {
            path: `jobs/${index}.json`,
            value: job(
              index,
              zone,
              zone === 'UTC'
                ? 'pass'
                : zone === 'America/New_York'
                  ? newYork
                  : 'fail',
            ),
          },
          {
            path: `jobs/fixed-${index}.json`,
            value: job(index, zone, 'pass', { version: 'v3.3.1' }),
          },
        ]),
      },
      [],
      [],
      [],
    );
  const report = make('fail');
  expect(report.representatives).toEqual([
    'America/New_York',
    'Europe/Warsaw',
    'Europe/London',
  ]);
  expect(workflow(make('pass'))).toContain(
    'tz: ["UTC","Europe/Warsaw","Europe/London","Africa/Casablanca"]',
  );
  const html = renderHtml(report);
  expect(html).toContain('v3.3.0 buggy');
  expect(html).toContain('v3.3.1 fixed');
  expect(html).toContain('Europe <small>3 of 3 failed</small>');
  expect(html).toMatch(
    /class="square failed"[^>]+title="Europe\/&lt;unsafe&gt;: failed"/u,
  );
  expect(html).toContain('aria-label="America/New_York: passed"');
  expect(html).toContain('id="copy"');
  expect(
    html.match(/<summary>All time zones as text<\/summary>/gu),
  ).toHaveLength(1);
  expect(html).not.toContain('Finished jobs repeated after restart');
});

it('does not claim pair or grid coverage from a plan alone', () => {
  expect(
    analyzeNight({
      id: 'partial',
      summary: {},
      events: [
        event(1, 0, 'workload_planned', {
          jobs: 1,
          pairs: [{ version: 'v3.3.0', nodeImage: node }],
        }),
      ],
    }).pairs,
  ).toBeUndefined();
});
