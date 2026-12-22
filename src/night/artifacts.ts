import { randomUUID } from 'node:crypto';
import {
  closeSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import type { NightJob, NightStore } from '../storage/night-store.js';
import { configSchema, requestedPairs, type NightConfig } from './config.js';
import {
  classifyFindings,
  findingKey,
  latestVersion,
  type PairEvidence,
} from './workload.js';
import {
  analyze,
  inconclusive,
  type Observation,
  type Outcome,
} from './logic.js';

function atomicJson(path: string, value: unknown) {
  writeFileSync(`${path}.tmp`, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

export function saveResult(directory: string, job: NightJob, outcome: Outcome) {
  // Refunded attempts may reuse a number; retain the original diagnostic artifact.
  const suffix = outcome.status === 'inconclusive' ? `-${randomUUID()}` : '';
  const path = `jobs/${job.id}-${job.attempts}${suffix}.json`;
  atomicJson(join(directory, path), {
    job: job.id,
    attempt: job.attempts,
    stage: job.stage,
    version: job.version,
    tag: job.tag,
    environment: job.environment,
    outcome,
  });
  return path;
}

export function progress(store: NightStore, id: string) {
  const night = store.night(id);
  return {
    id,
    status: night.status,
    completionReason: store.completionReason(id),
    configHash: night.config_hash,
    startedAt: new Date(night.started_at).toISOString(),
    finishedAt:
      night.finished_at === null
        ? null
        : new Date(night.finished_at).toISOString(),
    restarts: night.restarts,
    counts: store.counts(id),
    budget: {
      calls: night.calls,
      inputTokens: night.tokens,
      unreportedCalls: night.unknown,
      elapsedMs: (night.finished_at ?? store.now()) - night.started_at,
      plannerStopped: night.budget_stop,
    },
  };
}

function* observations(
  store: NightStore,
  id: string,
  directory: string,
  onlyFailures = false,
): Iterable<Observation> {
  for (const job of store.evidence(id)) {
    if (onlyFailures && (job.repeat !== 0 || job.outcome !== 'fail')) continue;
    let outcome = inconclusive('No usable job result.');
    if (job.status === 'done' && job.result_path) {
      try {
        const result = JSON.parse(
          readFileSync(join(directory, job.result_path), 'utf8'),
        ) as { outcome?: Outcome };
        if (result.outcome) outcome = result.outcome;
      } catch {
        /* SQLite progress remains authoritative if an artifact is missing. */
      }
    }
    yield { ...job, outcome };
  }
}

function stageCoverage(planned: number) {
  return { planned, conclusive: 0, inconclusive: 0, notRun: 0 };
}

function pairCoverage(pair: PairEvidence, config: NightConfig, zones: number) {
  const coverage = {
    A: stageCoverage(Math.min(zones, config.stageAZoneLimit ?? zones)),
    B: stageCoverage(Math.min(zones, config.stageBZoneLimit ?? zones)),
    confirmations: stageCoverage(0),
  };
  if (pair.status === 'unsupported' && !pair.nodeImage) {
    coverage.A.notRun = coverage.A.planned;
    coverage.B.notRun = coverage.B.planned;
  }
  return { ...pair, coverage };
}

function exportFindings(
  store: NightStore,
  id: string,
  directory: string,
  zones: string[],
  pairs: PairEvidence[] | undefined,
) {
  const config = configSchema.safeParse(
    JSON.parse(store.night(id).config) as unknown,
  );
  if (!config.success) return; // Legacy SQLite runs have no C6 workload manifest.
  const requested: PairEvidence[] =
    pairs ??
    requestedPairs(config.data).map((spec) => ({
      ...spec,
      nodeImage: '',
      status: 'pending',
    }));
  const coverage = requested.map((pair) =>
    pairCoverage(pair, config.data, zones.length),
  );
  const byImage = new Map(
    coverage.map((pair) => [
      JSON.stringify([pair.version, pair.nodeImage]),
      pair.coverage,
    ]),
  );
  for (const job of store.evidence(id)) {
    const pair = byImage.get(
      JSON.stringify([job.version, job.environment.nodeImage]),
    );
    if (!pair) continue;
    const tally = job.repeat ? pair.confirmations : pair[job.stage];
    if (job.repeat) tally.planned++;
    if (job.status === 'done') tally.conclusive++;
    if (job.status === 'quarantined' || job.status === 'failed')
      tally.inconclusive++;
    if (job.status === 'not_run') tally.notRun++;
  }
  const failures = new Set<string>();
  for (const { environment, outcome } of observations(
    store,
    id,
    directory,
    true,
  ))
    for (const { file, status } of outcome.files)
      if (status === 'fail') failures.add(findingKey(file, environment.tz));
  const findings = failures.size
    ? classifyFindings(observations(store, id, directory), failures)
    : [];
  atomicJson(join(directory, 'findings.json'), {
    id,
    completionReason: store.completionReason(id),
    zoneInventoryAvailable: zones.length > 0,
    latest: {
      version: latestVersion,
      unverifiedCandidates: findings.filter(({ classifications }) =>
        classifications.includes('still_failing_latest'),
      ).length,
    },
    coverage,
    findings,
  });
}

export function exportNight(
  store: NightStore,
  id: string,
  directory: string,
  final = false,
) {
  const timeline = join(directory, 'timeline.jsonl');
  const fd = openSync(`${timeline}.tmp`, 'w', 0o600);
  try {
    for (const event of store.events(id))
      writeSync(fd, `${JSON.stringify(event)}\n`);
  } finally {
    closeSync(fd);
  }
  renameSync(`${timeline}.tmp`, timeline);
  const row = store.night(id);
  const zones = row.zones === null ? [] : (JSON.parse(row.zones) as string[]);
  const pairs = final ? store.pairs(id) : undefined;
  atomicJson(join(directory, 'summary.json'), {
    ...progress(store, id),
    supportedTimeZones: zones,
    ...(final && !pairs ? analyze(observations(store, id, directory)) : {}),
    ...(final && pairs ? { findings: 'findings.json' } : {}),
  });
  if (final) exportFindings(store, id, directory, zones, pairs);
}
