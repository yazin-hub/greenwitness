import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { NightStore } from '../storage/night-store.js';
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

export async function runNight(
  store: NightStore,
  id: string,
  paths: NightPaths,
  run: Command,
  planner: Planner,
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
      ensureDisk(directory, 0.25);
      await scheduler.reorder();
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
      store.finish(id, job, result, saveResult(directory, job, result));
    }
    store.terminal(id, 'completed');
  } catch (error) {
    if (!(error instanceof PreflightError)) throw error;
    store.terminal(id, 'aborted', error.message);
    process.stderr.write(`Night aborted: ${error.message}\n`);
  } finally {
    clearInterval(timer);
  }
  exportNight(store, id, directory, true);
}
