import { createHash } from 'node:crypto';
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  NightStore,
  QueueScope,
  SystemicPause,
} from '../storage/night-store.js';
import { exportNight, saveResult } from './artifacts.js';
import { configHash, configSchema } from './config.js';
import {
  discoverZones,
  ensureDisk,
  executeJob,
  preflight,
  predictionEvidence,
  preparePair,
  PreflightError,
  type Command,
  type PreparedImage,
} from './containers.js';
import { inconclusive, parseJson, type Outcome } from './logic.js';
import { NightPlanner, type Planner } from './planner.js';
import { pairJobs, type PairEvidence } from './workload.js';

export interface NightPaths {
  directory: string;
  scratch: string;
  mirror: string;
}
const heartbeatMs = 5 * 60_000;
const diskPauseMs = 5 * 60_000;
class WallClockExpired extends Error {}

function diagnosticSignature(result: Outcome) {
  if (result.status !== 'inconclusive') return;
  const tail = result.container?.tail.map((line) =>
    line
      .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/gu, '[duration]')
      .replace(/\b\d{2}:\d{2}:\d{2}\b/gu, '[time]')
      .replace(/\bgw-night-[\w-]+\b/gu, '[container]'),
  );
  return createHash('sha256')
    .update(
      JSON.stringify([result.diagnostics, result.container?.exitCode, tail]),
    )
    .digest('hex');
}

function lowDiskReason(
  check: typeof ensureDisk,
  paths: NightPaths,
  minimum: number,
) {
  try {
    check(paths.directory, minimum);
    check(paths.scratch, minimum);
  } catch (error) {
    if (!(error instanceof PreflightError)) throw error;
    return error.message;
  }
}

export async function runNight(
  store: NightStore,
  id: string,
  paths: NightPaths,
  run: Command,
  planner: Planner,
  {
    wait = delay,
    checkDisk = ensureDisk,
  }: {
    wait?: (ms: number) => Promise<unknown>;
    checkDisk?: typeof ensureDisk;
  } = {},
) {
  const night = store.night(id);
  if (night.status !== 'running') return;
  const config = configSchema.parse(parseJson(night.config));
  if (configHash(config) !== night.config_hash)
    throw new PreflightError(
      'Stored night configuration does not match its hash.',
    );
  const { directory, scratch } = paths;
  const remainingMs = () =>
    night.started_at + config.budget.wallMs - store.now();
  function requireTime() {
    const remaining = remainingMs();
    if (remaining <= 0) throw new WallClockExpired();
    return remaining;
  }
  const timedRun: Command = (tool, args, timeoutMs) => {
    // Always permit cleanup even when the test used the last of the budget.
    if (tool === 'docker' && args[0] === 'container' && args[1] === 'rm')
      return run(tool, args, timeoutMs);
    return run(tool, args, Math.min(timeoutMs, requireTime()));
  };
  async function boundedWait(ms: number) {
    await wait(Math.min(ms, requireTime()));
    requireTime();
  }
  function heartbeat() {
    store.event(id, 'heartbeat', { counts: store.counts(id) });
    exportNight(store, id, directory);
  }
  async function pauseAndCheckSystemic(pause: SystemicPause) {
    exportNight(store, id, directory);
    const remaining = pause.until - store.now();
    if (remaining > 0) await boundedWait(remaining);
    if (pause.number < 4) return false;
    store.terminal(
      id,
      'systemic_failure',
      `Stopped after four pauses without a conclusive job. ${pause.reason}`,
    );
    return true;
  }
  async function hasDiskForJob() {
    const lowDisk = lowDiskReason(checkDisk, paths, config.minFreeGb);
    if (!lowDisk) return true;
    store.event(id, 'disk_pause', { reason: lowDisk, delayMs: diskPauseMs });
    exportNight(store, id, directory);
    await boundedWait(diskPauseMs);
    const stillLow = lowDiskReason(checkDisk, paths, config.minFreeGb);
    if (!stillLow) return true;
    store.terminal(
      id,
      'disk_low',
      `Free disk remained below the threshold after a pause. ${stillLow}`,
    );
    return false;
  }
  const timer = setInterval(() => {
    try {
      heartbeat();
    } catch {
      process.stderr.write(
        'Night heartbeat could not be written; check SQLite and disk space.\n',
      );
    }
  }, heartbeatMs);
  try {
    heartbeat();
    requireTime();
    const saved = store.pairs(id);
    const { mirror, pairs } = await preflight(
      timedRun,
      config,
      directory,
      paths.mirror,
      scratch,
      saved,
    );
    // The supervisor removes interrupted job containers before restarting the worker.
    for (const name of readdirSync(scratch))
      if (name.startsWith('build-'))
        rmSync(join(scratch, name), { recursive: true, force: true });
    const scheduler = new NightPlanner(store, id, config, planner);
    const zones = await planWorkload(pairs, !!saved);
    if (pairs.some(({ status }) => status === 'pending'))
      await scheduler.predict(zones, () =>
        predictionEvidence(timedRun, mirror),
      );
    const scopes = await prepareWorkload(pairs, mirror, scheduler);
    const pending = store.pendingSystemicPause(id);
    if (pending && (await pauseAndCheckSystemic(pending))) return;
    if (await runScopes(scopes, scheduler)) store.terminal(id, 'completed');
  } catch (error) {
    if (
      error instanceof WallClockExpired ||
      (error instanceof PreflightError && remainingMs() <= 0)
    )
      store.completeBudget(id);
    else {
      if (!(error instanceof PreflightError)) throw error;
      store.terminal(id, 'aborted', error.message);
      process.stderr.write(`Night aborted: ${error.message}\n`);
    }
  } finally {
    clearInterval(timer);
    if (store.night(id).status !== 'running')
      exportNight(store, id, directory, true);
  }

  async function planWorkload(pairs: PairEvidence[], saved: boolean) {
    let zones = night.zones ? (JSON.parse(night.zones) as string[]) : [];
    if (saved) return zones;
    const first = pairs.find(({ status }) => status === 'pending');
    if (first && !night.zones) {
      await timedRun(
        'docker',
        ['container', 'rm', '-f', `gw-night-${id}-zones`],
        15_000,
      );
      zones = await discoverZones(timedRun, id, first.nodeImage);
    }
    const jobs = pairs
      .filter(({ nodeImage }) => nodeImage)
      .flatMap((pair) => [
        ...pairJobs(pair, 'A', zones, config.stageAZoneLimit),
        ...pairJobs(pair, 'B', zones, config.stageBZoneLimit),
      ]);
    store.seedPlan(id, pairs, jobs, zones);
    return zones;
  }

  async function prepareOne(pair: PairEvidence, mirror: string, index: number) {
    requireTime();
    if (pair.status === 'unsupported') {
      store.pairResult(id, pair);
      return;
    }
    try {
      const image = await preparePair(
        timedRun,
        pair,
        mirror,
        scratch,
        id,
        index,
        config,
      );
      store.pairResult(id, {
        ...pair,
        status: 'supported',
        command: image.command,
      });
      return image;
    } catch (error) {
      requireTime();
      if (!(error instanceof PreflightError)) throw error;
      store.pairResult(id, {
        ...pair,
        status: 'unsupported',
        reason: error.message,
      });
    }
  }

  type PreparedScope = { scope: QueueScope; image: PreparedImage };
  async function prepareWorkload(
    pairs: PairEvidence[],
    mirror: string,
    scheduler: NightPlanner,
  ) {
    const scopes: PreparedScope[] = [];
    for (const [index, pair] of pairs.entries()) {
      const image = await prepareOne(pair, mirror, index);
      if (image) {
        const { version, nodeImage } = pair;
        for (const stage of ['A', 'B'] as const)
          scopes.push({ scope: { version, nodeImage, stage }, image });
      }
      const next = scopes.find(({ scope }) => store.hasQueued(id, scope));
      if (next) await scheduler.reorder(next.scope);
    }
    return scopes;
  }

  async function runScopes(scopes: PreparedScope[], scheduler: NightPlanner) {
    for (let index = 0; index < scopes.length;) {
      const { scope, image } = scopes[index]!;
      const result = await runQueue(scope, image, scheduler);
      if (result === 'stopped') return false;
      // A systemic refund can requeue jobs from the previous pair or stage.
      index = result === 'revisit' ? 0 : index + 1;
    }
    return true;
  }

  async function runQueue(
    scope: QueueScope,
    image: PreparedImage,
    scheduler: NightPlanner,
  ) {
    while (store.hasQueued(id, scope)) {
      requireTime();
      await scheduler.reorder(scope);
      requireTime();
      if (!(await hasDiskForJob())) return 'stopped';
      const job = store.claim(id, scope);
      if (!job) throw new Error('Night queue unexpectedly empty.');
      let result: Outcome;
      try {
        result = await executeJob(timedRun, id, job, image, config, scratch);
      } catch (error) {
        if (error instanceof WallClockExpired) throw error;
        result = inconclusive(
          'Job runner could not launch, read or clean up the container.',
        );
      }
      if (result.status === 'inconclusive') requireTime();
      const pause = store.finish(
        id,
        job,
        result,
        saveResult(directory, job, result),
        diagnosticSignature(result),
      );
      if (pause)
        return (await pauseAndCheckSystemic(pause)) ? 'stopped' : 'revisit';
    }
    return 'done';
  }
}
