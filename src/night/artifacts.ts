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
): Iterable<Observation> {
  for (const job of store.evidence(id)) {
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
  atomicJson(join(directory, 'summary.json'), {
    ...progress(store, id),
    supportedTimeZones:
      row.zones === null ? [] : (JSON.parse(row.zones) as string[]),
    ...(final ? analyze(observations(store, id, directory)) : {}),
  });
}
