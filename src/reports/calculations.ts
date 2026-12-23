import { byCodeUnit } from '../night/logic.js';
import { redactReplayText } from '../runner/replay-target.js';

export const versions = ['v3.3.0', 'v3.3.1'] as const;
export const targetFile = 'src/getISOWeek/test.ts';
export const crewZones = [
  'UTC',
  'America/New_York',
  'Asia/Kolkata',
  'Pacific/Chatham',
];
export const sixHours = 6 * 60 * 60_000;

export const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
export const rows = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];
export const text = (value: unknown) =>
  typeof value === 'string' && value.length ? value : undefined;
export const number = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;
export const stamp = (value: unknown) => {
  const time = Date.parse(text(value) ?? '');
  return Number.isFinite(time) ? time : undefined;
};
const strings = (value: unknown) =>
  rows(value).flatMap((entry) => text(entry) ?? []);
const unique = (values: string[]) => [...new Set(values)].sort(byCodeUnit);

export function redact(value: unknown, homes: readonly string[]): unknown {
  if (typeof value === 'string')
    return redactReplayText(
      value.replaceAll(/\b[A-Z]:[\\/]Users[\\/][^\\/\s]+/giu, '[home]'),
      homes,
    );
  if (Array.isArray(value))
    return value.map((item: unknown) => redact(item, homes));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redact(item, homes)]),
    );
  }
  return value;
}

export function timeline(input: unknown[] | undefined) {
  return input
    ?.map((value) => {
      const event = record(value);
      return {
        seq: number(event.seq),
        at: text(event.at),
        kind: text(event.kind),
        data: record(event.data),
      };
    })
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
}

type Events = ReturnType<typeof timeline>;
export function continuous(events: Events) {
  let best: { start: number; end: number; ms: number } | undefined;
  let start: number | undefined;
  let previous: number | undefined;
  let last: number | undefined;
  for (const event of events ?? []) {
    const time = stamp(event.at);
    if (time !== undefined) last = time;
    if (
      event.kind === 'restart' ||
      event.kind === 'supervisor_stop' ||
      time === undefined
    ) {
      start = previous = undefined;
      continue;
    }
    if (
      previous === undefined ||
      time < previous ||
      time - previous > 6 * 60_000
    )
      start = time;
    previous = time;
    const ms = time - start!;
    if (!best || ms > best.ms) best = { start: start!, end: time, ms };
  }
  return { best, last };
}

export function restartStats(events: Events) {
  const done = new Set<number>();
  const restarts: {
    at: string | undefined;
    before: Set<number>;
    reran: Set<number>;
  }[] = [];
  for (const { kind, at, data } of events ?? []) {
    const job = number(data.job);
    if (kind === 'restart')
      restarts.push({ at, before: new Set(done), reran: new Set() });
    if (job === undefined) continue;
    if (kind === 'job_start' || kind === 'job_end') {
      for (const restart of restarts)
        if (restart.before.has(job)) restart.reran.add(job);
    }
    if (kind === 'job_end' && data.status === 'done') done.add(job);
  }
  return restarts.map(({ at, before, reran }) => ({
    at,
    before: before.size,
    reran: reran.size,
  }));
}

export function compactJob(input: unknown) {
  const job = record(input);
  const env = record(job.environment);
  const outcome = record(job.outcome);
  const files = rows(outcome.files).map(record);
  return {
    job: number(job.job),
    attempt: number(job.attempt),
    stage: text(job.stage),
    version: text(job.version),
    tz: text(env.tz),
    node: text(env.nodeImage),
    status: text(outcome.status),
    failingFiles: files.flatMap((file) =>
      file.status === 'fail' ? (text(file.file) ?? []) : [],
    ),
    repeat: number(job.repeat),
    targetStatus: text(files.find((f) => f.file === targetFile)?.status),
  };
}

type Job = ReturnType<typeof compactJob>;
const node20 = (node: string | undefined) =>
  /^node:20(?:[.@-]|$)/u.test(node ?? '');
const jobCell = (job: Job) =>
  JSON.stringify([job.version, job.node, job.stage, job.tz]);
// Legacy artifacts omit repeat. Initial jobs are seeded before confirmation jobs,
// so the first ID per cell is the original; higher attempts of that ID are retries.
function originalJobs(jobs: Job[]) {
  const cells = new Map<string, Job>();
  for (const job of jobs) {
    if (job.job === undefined || (job.repeat ?? 0) !== 0) continue;
    const key = jobCell(job);
    const previous = cells.get(key);
    if (
      !previous ||
      job.job < previous.job! ||
      (job.job === previous.job &&
        (job.attempt ?? 0) >= (previous.attempt ?? 0))
    )
      cells.set(key, job);
  }
  return [...cells.values()];
}

export type ZoneStatus = 'failed' | 'passed' | 'inconclusive' | 'not run';
const testStatus = (status: unknown): ZoneStatus =>
  status === 'fail' ? 'failed' : status === 'pass' ? 'passed' : 'inconclusive';
export function zoneGrid(
  jobs: Job[] | undefined,
  inventory: string[],
  version: string,
) {
  if (!jobs) return undefined;
  const targeted = originalJobs(jobs).filter(
    (job) => job.stage === 'A' && job.version === version && node20(job.node),
  );
  const zones = unique([
    ...inventory,
    ...targeted.flatMap((job) => job.tz ?? []),
  ]);
  return zones.map((zone) => {
    const statuses = new Set(
      targeted
        .filter((job) => job.tz === zone)
        .map((job) =>
          testStatus(
            job.targetStatus ??
              (job.status === 'inconclusive' ? job.status : undefined),
          ),
        ),
    );
    const status: ZoneStatus =
      statuses.size > 1 ? 'inconclusive' : ([...statuses][0] ?? 'not run');
    return {
      zone,
      region: zone.includes('/') ? zone.split('/')[0]! : 'Other',
      status,
    };
  });
}

function pairCoverage(events: Events, jobs: Job[] | undefined) {
  const plan = events?.find(({ kind }) => kind === 'workload_planned')?.data;
  const pairs = rows(plan?.pairs).map(record);
  if (!jobs || !pairs.length) return undefined;
  const runnable = pairs.filter((pair) => text(pair.nodeImage));
  const planned = number(plan?.jobs);
  const target =
    planned !== undefined && runnable.length
      ? planned / runnable.length
      : undefined;
  const cells = originalJobs(jobs);
  const result = { full: 0, partial: 0, notRun: 0, unknown: 0 };
  for (const pair of pairs) {
    const matches = cells.filter(
      (job) => job.version === pair.version && job.node === pair.nodeImage,
    );
    const conclusive = matches.filter(
      ({ status }) => status === 'pass' || status === 'fail',
    ).length;
    if (!matches.length) result.notRun++;
    else if (target === undefined || !Number.isInteger(target))
      result.unknown++;
    else if (conclusive === target) result.full++;
    else result.partial++;
  }
  return result;
}

export type NamedInput = { id: string; value: unknown; log?: unknown[] };
export type NightInput = {
  id: string;
  summary: unknown;
  events?: unknown[];
  jobs?: { path: string; value: unknown }[];
};

function plannerCounts(events: Events) {
  if (!events) return undefined;
  let accepted = 0;
  let rejected = 0;
  let calls = 0;
  for (const { kind, data } of events) {
    if (kind === 'planner_start') calls++;
    if (kind !== 'prediction' && kind !== 'planner_decision') continue;
    if (data.status === 'accepted') accepted++;
    else if (
      data.status === 'fallback' ||
      data.status === 'rejected' ||
      number(data.inputTokens) !== undefined ||
      number(data.estimatedInputTokens) !== undefined
    )
      rejected++;
  }
  return {
    accepted,
    rejected,
    unclassified: Math.max(0, calls - accepted - rejected),
  };
}

export function analyzeNight(input: NightInput) {
  const summary = record(input.summary);
  const events = timeline(input.events);
  const counts = record(summary.counts);
  const results = input.jobs?.map(({ path, value }) => ({
    path,
    job: compactJob(value),
  }));
  const ends = events?.filter(({ kind }) => kind === 'job_end');
  const resultPaths = new Set(ends?.map(({ data }) => text(data.resultPath)));
  const jobs = results
    ?.filter(({ path }) => !events || resultPaths.has(path))
    .map(({ job }) => job);
  const inventory = strings(summary.supportedTimeZones);
  const window = continuous(events);
  const tally = (outcome: string) =>
    ends?.filter(({ data }) => data.outcome === outcome).length;
  const grid = versions.map((version) => zoneGrid(jobs, inventory, version));
  return {
    id: input.id,
    status: text(summary.status),
    reason: text(summary.completionReason),
    start: stamp(summary.startedAt),
    finished: stamp(summary.finishedAt),
    ...window,
    counts: {
      done:
        number(counts.done) ??
        (ends &&
          new Set(
            ends
              .filter(({ data }) => data.status === 'done')
              .map(({ data }) => data.job),
          ).size),
      failed: tally('fail'),
      infra: tally('inconclusive'),
      quarantined:
        number(counts.quarantined) ??
        events?.filter(({ kind }) => kind === 'quarantine').length,
      restarts:
        number(summary.restarts) ??
        events?.filter(({ kind }) => kind === 'restart').length,
      pending: ['queued', 'running', 'not_run'].every(
        (key) => number(counts[key]) !== undefined,
      )
        ? Number(counts.queued) +
          Number(counts.running) +
          Number(counts.not_run)
        : undefined,
    },
    planner: plannerCounts(events),
    pairs: pairCoverage(events, jobs),
    restartDetails: restartStats(events),
    grid,
    outsideTimeline:
      events && results && jobs ? results.length - jobs.length : undefined,
    evidence: {
      timeline: events?.map(({ data, ...event }) => ({
        ...event,
        data: Object.fromEntries(
          [
            'job',
            'attempt',
            'status',
            'outcome',
            'resultPath',
            'counts',
            'reason',
            'number',
            'allowed',
            'phase',
            'inputTokens',
            'estimatedInputTokens',
            'zones',
            'jobs',
            'count',
          ]
            .filter((key) => data[key] !== undefined)
            .map((key) => [key, data[key]])
            .concat(
              event.kind === 'workload_planned'
                ? [
                    [
                      'pairs',
                      rows(data.pairs)
                        .map(record)
                        .map(({ version, nodeImage }) => ({
                          version,
                          nodeImage,
                        })),
                    ],
                  ]
                : [],
            ),
        ),
      })),
      jobs: results?.map(({ job }) => ({
        failingFiles: job.failingFiles,
        job: job.job ?? null,
        attempt: job.attempt ?? null,
        stage: job.stage ?? null,
        version: job.version ?? null,
        tz: job.tz ?? null,
        node: job.node?.split('@')[0] ?? null,
        status: job.status ?? null,
      })),
    },
  };
}

export function analyzeCrew(input: NamedInput) {
  const report = record(input.value);
  const events = (input.log ?? rows(report.events)).map(record);
  const last =
    events.findLast(
      ({ step, phase }) => step === 'report' && phase === 'finished',
    ) ?? {};
  const round = record(
    rows(report.rounds).at(-1) ??
      events.findLast((event) => event.round)?.round,
  );
  const issue = record(
    report.issue ?? events.find((event) => event.issue)?.issue,
  );
  const witness = record(round.witness);
  const gatekeeper = record(round.gatekeeper);
  const start = stamp(
    report.startedAt ?? events.find(({ step }) => step === 'start')?.at,
  );
  const end = stamp(report.reportedAt ?? last.at);
  const dryRun =
    report.dryRun ?? events.find(({ step }) => step === 'start')?.dryRun;
  const status = text(report.status ?? last.status);
  const pr = number(record(round.published).pr ?? gatekeeper.pr);
  const diff = text(round.diff);
  return {
    id: input.id,
    status,
    reason: text(report.reason ?? last.reason),
    rule: text(issue.rule),
    file: text(issue.file),
    pr: !dryRun && pr && Number.isSafeInteger(pr) && pr > 0 ? pr : undefined,
    rehearsal: dryRun === true,
    gate1:
      typeof witness.passed === 'boolean'
        ? witness.passed
          ? 'passed'
          : 'failed'
        : undefined,
    gate2: text(gatekeeper.outcome),
    github: text(gatekeeper.github),
    sonar: text(gatekeeper.sonar),
    diff,
    duration:
      start !== undefined && end !== undefined && end >= start
        ? end - start
        : undefined,
    zones: crewZones.map((zone) => {
      const result = rows(witness.matrix)
        .map(record)
        .find((item) => item.zone === zone);
      return {
        zone,
        ok: result?.ok,
        passed: number(result?.passed),
        failed: number(result?.failed),
      };
    }),
    failed:
      status === 'budget_exceeded' ||
      status === 'failed' ||
      (status === 'needs_human' && !(dryRun && witness.passed === true)),
  };
}

export function analyzePhase7(inputs: NamedInput[]) {
  const observed: string[] = [];
  const misses: string[] = [];
  const utc: string[] = [];
  const evidence: string[] = [];
  for (const { id, value } of inputs) {
    const report = record(value);
    const replay = record(report.replay);
    const matrix = rows(replay.matrix)
      .map(record)
      .filter(({ version }) => version === 'buggy');
    const passed = (zone: string) =>
      matrix.some(
        (row) =>
          row.tz === zone &&
          row.complete === true &&
          row.fail === 0 &&
          row.inconclusive === 0 &&
          (number(row.pass) ?? 0) > 0,
      );
    const target = record(replay.target);
    if (
      target.testFile === targetFile &&
      node20(text(target.image)) &&
      record(record(target.versions).buggy).tag === versions[0] &&
      passed('UTC')
    )
      utc.push(id);
    const suggested = strings(record(report.decision).timeZones).filter(
      (zone) => zone !== 'UTC' && zone !== 'Etc/UTC',
    );
    if (suggested.length || utc.includes(id)) evidence.push(id);
    for (const zone of suggested) {
      if (matrix.some((row) => row.tz === zone && row.complete === true))
        observed.push(zone);
      if (passed(zone)) misses.push(zone);
    }
  }
  return {
    misses: observed.length ? unique(misses) : undefined,
    utc,
    evidence,
  };
}

export function buildReport(
  night: NightInput,
  earlier: NightInput[],
  crew: NamedInput[],
  phase7: NamedInput[],
  mergedPrs: readonly number[] = [],
) {
  const main = analyzeNight(night);
  const phase = analyzePhase7(phase7);
  const grid = main.grid[0];
  const utc = grid?.find(({ zone }) => zone === 'UTC' || zone === 'Etc/UTC');
  const replayControl =
    (!utc || utc.status === 'not run') && phase.utc.length > 0;
  const tested = grid?.filter(
    ({ zone, status }) =>
      zone !== 'UTC' &&
      zone !== 'Etc/UTC' &&
      (status === 'passed' || status === 'failed'),
  );
  const failing = tested?.filter(({ status }) => status === 'failed') ?? [];
  const representatives = [
    'America/New_York',
    'Europe/Warsaw',
    'Europe/London',
    'Africa/Casablanca',
  ]
    .filter((zone) => failing.some((row) => row.zone === zone))
    .slice(0, 3);
  return {
    main,
    earlier: earlier.map(analyzeNight),
    crew: crew.map((input) => {
      const run = analyzeCrew(input);
      return {
        ...run,
        merged: run.pr !== undefined && mergedPrs.includes(run.pr),
      };
    }),
    phase,
    representatives,
    headline: {
      utc: replayControl ? 'passed' : utc?.status,
      replayControl,
      failed: tested?.length ? failing.length : undefined,
      tested: tested?.length || undefined,
    },
  };
}

export type Report = ReturnType<typeof buildReport>;
