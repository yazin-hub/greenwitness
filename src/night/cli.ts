import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { openStateLock, stateRoot } from '../runner/baseline-state.js';
import { NightStore } from '../storage/night-store.js';
import { progress } from './artifacts.js';
import { configSchema } from './config.js';
import { command, nightScratch } from './containers.js';
import { parseJson } from './logic.js';
import { tirionPlanner } from './planner.js';
import { runNight } from './run.js';
import { startWorker, supervise } from './supervisor.js';

const usage =
  'Usage: npm run night -- --config <file> | --resume <night-id> | --status <night-id>';
const idPattern = /^[0-9a-f]{32}$/u;

function resolveConfigFile(root: string, input: string) {
  const name = basename(input);
  if (
    !/^[a-z0-9][a-z0-9-]*\.json$/u.test(name) ||
    (input !== name && input !== `config/${name}`)
  )
    return undefined;
  try {
    const configDir = realpathSync(resolve(root, 'config'));
    const entries = readdirSync(configDir, { withFileTypes: true });
    const entry = entries.find(
      (entry) => entry.name === name && entry.isFile(),
    );
    return entry ? join(configDir, entry.name) : undefined;
  } catch {
    // Missing or inaccessible paths are rejected as invalid config arguments.
    return undefined;
  }
}

function rejectArgument(message: string) {
  process.stderr.write(`${message}\n`);
  return 2;
}

export async function nightCli(args: string[], root = process.cwd()) {
  const { values } = parseArgs({
    args,
    options: {
      config: { type: 'string' },
      resume: { type: 'string' },
      status: { type: 'string' },
      worker: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });
  const { config, resume, status, worker } = values;
  if (Object.keys(values).length !== 1 || (worker && !process.send))
    throw new Error(usage);
  const id = resume ?? status ?? worker ?? randomUUID().replaceAll('-', '');
  if (!idPattern.test(id))
    return rejectArgument(
      'Invalid night ID: expected 32 lowercase hexadecimal characters.',
    );
  const configFile =
    config === undefined ? undefined : resolveConfigFile(root, config);
  if (config !== undefined && configFile === undefined)
    return rejectArgument(
      'Invalid --config: expected a regular .json file inside the repository config/ directory.',
    );
  const settings =
    configFile === undefined
      ? undefined
      : configSchema.parse(parseJson(readFileSync(configFile, 'utf8')));
  const local = stateRoot(join(root, '.local'), settings !== undefined);
  const store = new NightStore(join(local, 'experiments.sqlite'));
  try {
    if (status !== undefined) {
      process.stdout.write(`${JSON.stringify(progress(store, id), null, 2)}\n`);
      return 0;
    }
    const current =
      settings ?? configSchema.parse(parseJson(store.night(id).config));
    const data = stateRoot(join(local, 'nights', id), settings !== undefined);
    const directory = stateRoot(
      join(root, 'runs', 'nights', id),
      settings !== undefined,
    );
    const scratch = nightScratch(current.scratchRoot, id);
    const paths = {
      directory,
      scratch,
      mirror: join(homedir(), '.greenwitness', 'cache', 'date-fns.git'),
    };
    if (worker !== undefined) {
      const lock = openStateLock(data, 'baseline-lock.sqlite');
      try {
        lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
        const disconnected = () => process.exit(1);
        process.once('disconnect', disconnected);
        await runNight(store, id, paths, command, tirionPlanner);
        process.removeListener('disconnect', disconnected);
        if (process.connected) process.disconnect?.();
        return store.night(id).status === 'completed' ? 0 : 1;
      } finally {
        lock.close();
      }
    }
    const lock = openStateLock(data, 'execution-lock.sqlite');
    try {
      lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
      if (settings) {
        stateRoot(join(directory, 'jobs'), true);
        store.create(id, settings);
      }
      process.stdout.write(`Night ID: ${id}\n`);
      const stop = new AbortController();
      const signal = () => stop.abort();
      process.once('SIGINT', signal);
      process.once('SIGTERM', signal);
      try {
        return await supervise({
          store,
          id,
          paths,
          command,
          launch: startWorker(fileURLToPath(import.meta.url)),
          maxRestarts: current.maxRestarts,
          signal: stop.signal,
          resume: resume !== undefined,
        });
      } finally {
        process.removeListener('SIGINT', signal);
        process.removeListener('SIGTERM', signal);
      }
    } finally {
      lock.close();
    }
  } finally {
    store.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void nightCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(
        `${error instanceof Error ? error.message : 'Night command failed.'}\n`,
      );
      process.exitCode = 1;
      if (process.channel) process.disconnect?.();
    });
}
