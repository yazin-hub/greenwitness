import { createHash } from 'node:crypto';
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { NightStore, SystemicPause } from '../storage/night-store.js';
import { exportNight, saveResult } from './artifacts.js';
import { baseImage, configHash, configSchema } from './config.js';
import {
  discoverZones,
  ensureDisk,
  executeJob,
  preflight,
  predictionEvidence,
  prepareImages,
  PreflightError,
  type Command,
} from './containers.js';
import { inconclusive, matrix, parseJson, type Outcome } from './logic.js';
import { NightPlanner, type Planner } from './planner.js';

export interface NightPaths {
  directory: string;
  scratch: string;
  mirror: string;
}
const heartbeatMs = 5 * 60_000;
const diskPauseMs = 5 * 60_000;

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
  function heartbeat() {
    store.event(id, 'heartbeat', { counts: store.counts(id) });
    exportNight(store, id, directory);
  }
  async function pauseAndCheckSystemic(pause: SystemicPause) {
    exportNight(store, id, directory);
    const remaining = pause.until - store.now();
    if (remaining > 0) await wait(remaining);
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
    await wait(diskPauseMs);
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
    const { mirror, images: bases } = await preflight(
      run,
      config,
      directory,
      paths.mirror,
      scratch,
    );
    // The supervisor removes interrupted containers before restarting the worker.
    for (const name of readdirSync(scratch))
      if (name.startsWith('build-'))
        rmSync(join(scratch, name), { recursive: true, force: true });
    let zones: string[];
    if (night.zones) zones = JSON.parse(night.zones) as string[];
    else {
      await run(
        'docker',
        ['container', 'rm', '-f', `gw-night-${id}-zones`],
        15_000,
      );
      zones = await discoverZones(run, id);
      store.seed(
        id,
        'A',
        matrix('A', zones, [baseImage], [], config.stageAZoneLimit),
        zones,
      );
    }
    const scheduler = new NightPlanner(store, id, config, planner);
    await scheduler.predict(zones, () => predictionEvidence(run, mirror));
    const images = await prepareImages(run, bases, mirror, scratch, id, config);
    const pending = store.pendingSystemicPause(id);
    if (!(pending && (await pauseAndCheckSystemic(pending))))
      await runQueue(images, zones, bases, scheduler);
  } catch (error) {
    if (!(error instanceof PreflightError)) throw error;
    store.terminal(id, 'aborted', error.message);
    process.stderr.write(`Night aborted: ${error.message}\n`);
  } finally {
    clearInterval(timer);
  }
  exportNight(store, id, directory, true);

  async function runQueue(
    images: Awaited<ReturnType<typeof prepareImages>>,
    zones: string[],
    bases: string[],
    scheduler: NightPlanner,
  ) {
    for (;;) {
      if (!store.counts(id).queued) {
        if (store.hasStage(id, 'B')) break;
        store.seed(
          id,
          'B',
          matrix(
            'B',
            zones,
            bases,
            store.failedZones(id),
            config.stageBZoneLimit,
          ),
        );
        exportNight(store, id, directory);
      }
      await scheduler.reorder();
      if (!(await hasDiskForJob())) return;
      const job = store.claim(id);
      if (!job) throw new Error('Night queue unexpectedly empty.');
      let result: Outcome;
      try {
        result = await executeJob(run, id, job, images, config, scratch);
      } catch {
        result = inconclusive(
          'Job runner could not launch, read or clean up the container.',
        );
      }
      const pause = store.finish(
        id,
        job,
        result,
        saveResult(directory, job, result),
        diagnosticSignature(result),
      );
      if (pause && (await pauseAndCheckSystemic(pause))) return;
    }
    store.terminal(id, 'completed');
  }
}
