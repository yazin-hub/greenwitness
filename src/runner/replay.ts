import {
  spawnSync,
  type SpawnSyncOptionsWithStringEncoding,
  type SpawnSyncReturns,
} from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { ExperimentStore } from '../storage/experiment-store.js';
import { openStateLock, stateRoot } from './baseline-state.js';
import { replay, type Execute } from './replay-engine.js';
import { replayTarget, sanitizeOutput } from './replay-target.js';
import { runTirionReplay } from './tirion-replay.js';
import {
  dockerExecutable,
  gitExecutable,
  restrictedEnvironment,
} from './toolchain.js';

type Summary =
  ReturnType<typeof replay> | Awaited<ReturnType<typeof runTirionReplay>>;
type ReplayCommand =
  { investigator: false } | { investigator: true; resumeId?: string };
type CliResult = { summary: Summary; path: string };

function parseReplayCommand(args: string[]): ReplayCommand | undefined {
  if (args[0] !== '--target' || args[1] !== replayTarget.id) return undefined;
  if (args.length === 2) return { investigator: false };
  if (args[2] !== '--investigator' || args[3] !== 'tirion') return undefined;
  if (args.length === 4) return { investigator: true };
  if (args.length === 6 && args[4] === '--resume') {
    const id = z.uuid().safeParse(args[5]);
    if (id.success) return { investigator: true, resumeId: id.data };
  }
}

export async function replayCli(
  args: string[],
  run: (command: ReplayCommand) => CliResult | Promise<CliResult>,
  out: (message: string) => void,
  error: (message: string) => void,
  redactions: string[],
) {
  const command = parseReplayCommand(args);
  if (!command) {
    error(
      'Usage: npm run replay -- --target date-fns-isoweek [--investigator tirion [--resume <replay-id>]]',
    );
    return 2;
  }
  try {
    const { summary, path } = await run(command);
    if ('status' in summary) {
      if (summary.status === 'inconclusive') {
        out(`Investigator inconclusive: ${summary.reason}`);
        out(`Sanitized report: ${path}`);
        return 1;
      }
      out(`AI-chosen zones: ${summary.decision.timeZones.join(', ')}`);
      out(`Rationale: ${summary.decision.rationale}`);
    }
    out('Version | Time zone | Pass | Fail | Inconclusive');
    for (const cell of summary.matrix)
      out(
        `${summary.target.versions[cell.version].tag} | ${cell.tz} | ${cell.pass} | ${cell.fail} | ${cell.inconclusive}`,
      );
    out(summary.verdict);
    if ('exposedZones' in summary && summary.exposedZones.length > 0)
      out(`Exposed in: ${summary.exposedZones.join(', ')}`);
    out(`Sanitized report: ${path}`);
    return 0;
  } catch (cause) {
    error(
      `GreenWitness replay: ${sanitizeOutput(cause instanceof Error ? cause.message : 'Unexpected replay failure.', redactions).join(' ')}`,
    );
    return 1;
  }
}

export function localReplayInputs(
  root: string,
  home: string,
  execute: Execute,
  id: string,
) {
  const candidate = join(home, '.greenwitness', 'cache');
  const fromRoot = relative(root, candidate);
  if (
    !isAbsolute(fromRoot) &&
    !(fromRoot === '..' || fromRoot.startsWith(`..${sep}`))
  )
    throw new Error('The replay cache must be outside this repository.');
  const cache = stateRoot(candidate, true);
  const mirror = join(cache, 'date-fns.git');
  const initializeMirror = !lstatSync(mirror, { throwIfNoEntry: false });
  if (!initializeMirror) stateRoot(mirror);
  const workspace = mkdtempSync(join(cache, 'replay-'));
  return {
    id,
    target: replayTarget,
    mirror,
    workspace,
    initializeMirror,
    execute,
    pathsToRedact: [workspace, cache, home, root],
    prepare(directory: string, recipe: string) {
      mkdirSync(directory, { mode: 0o700 });
      writeFileSync(join(directory, 'Dockerfile'), recipe, {
        flag: 'wx',
        mode: 0o600,
      });
    },
  };
}

function writeReport(
  root: string,
  id: string,
  summary: Summary,
  resume = false,
) {
  const reportDirectory = stateRoot(join(root, 'runs', 'sanitized'), true);
  const filename = `replay-${id}.json`;
  const path = join(reportDirectory, filename);
  if (!resume || !lstatSync(path, { throwIfNoEntry: false }))
    writeFileSync(path, `${JSON.stringify(summary, null, 2)}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
  return `runs/sanitized/${filename}`;
}

export function localReplay(root: string, home: string, execute: Execute) {
  const inputs = localReplayInputs(root, home, execute, randomUUID());
  try {
    const store = new ExperimentStore(
      join(stateRoot(join(root, '.local'), true), 'experiments.sqlite'),
    );
    try {
      const storage = store.replays();
      const summary = replay({
        ...inputs,
        save: (run) => storage.save(inputs.id, replayTarget.id, run),
      });
      return { summary, path: writeReport(root, inputs.id, summary) };
    } finally {
      store.close();
    }
  } finally {
    rmSync(inputs.workspace, { recursive: true, force: true });
  }
}

export async function localTirionReplay(
  root: string,
  home: string,
  execute: Execute,
  onStart: (id: string) => void,
  resumeId?: string,
) {
  const id = resumeId === undefined ? randomUUID() : z.uuid().parse(resumeId);
  const state = stateRoot(join(root, '.local'), true);
  const directory = join(state, 'tirion-replay', id);
  if (resumeId && !lstatSync(directory, { throwIfNoEntry: false }))
    throw new Error('Unknown Tirion replay ID.');
  stateRoot(directory, !resumeId);
  const lock = openStateLock(directory, 'execution-lock.sqlite');
  try {
    lock.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
    onStart(id);
    const inputs = localReplayInputs(root, home, execute, id);
    try {
      const store = new ExperimentStore(join(state, 'experiments.sqlite'));
      try {
        const storage = store.replays();
        const summary = await runTirionReplay({
          ...inputs,
          checkpointPath: join(directory, 'checkpoints.sqlite'),
          resume: Boolean(resumeId),
          save: (run) => storage.save(id, replayTarget.id, run),
          record: (attempt) => storage.recordInvestigatorAttempt(id, attempt),
        });
        return {
          summary,
          path: writeReport(root, id, summary, Boolean(resumeId)),
        };
      } finally {
        store.close();
      }
    } finally {
      rmSync(inputs.workspace, { recursive: true, force: true });
    }
  } finally {
    lock.close();
  }
}

type Launch = (
  executable: string,
  args: string[],
  options: SpawnSyncOptionsWithStringEncoding,
) => SpawnSyncReturns<string>;

function resolveExecutorTools() {
  return { git: gitExecutable(), docker: dockerExecutable() };
}

export function processExecutor(
  home: string,
  tools: { git: string; docker: string; tar?: string } = resolveExecutorTools(),
  launch: Launch = spawnSync,
): Execute {
  return (tool, args, timeout) => {
    const result = launch(
      tool === 'tar' ? (tools.tar ?? '/usr/bin/tar') : tools[tool],
      [...args],
      {
        encoding: 'utf8',
        shell: false,
        timeout,
        killSignal: 'SIGKILL',
        maxBuffer: 2 * 1024 * 1024,
        env: {
          ...restrictedEnvironment(),
          ...(tool === 'git'
            ? {
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_CONFIG_GLOBAL: '/dev/null',
                GIT_TERMINAL_PROMPT: '0',
              }
            : { HOME: home }),
        },
      },
    );
    const timedOut =
      result.error &&
      'code' in result.error &&
      result.error.code === 'ETIMEDOUT';
    const reason = timedOut
      ? 'Process timed out.'
      : 'Process could not complete.';
    return {
      exitCode: result.status,
      stdout: result.stdout ?? '',
      output: [result.stderr, result.stdout, result.error ? reason : undefined]
        .filter(Boolean)
        .join('\n'),
      interrupted: Boolean(result.error || result.signal),
    };
  };
}

if (import.meta.main) {
  const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
  const home = realpathSync(homedir());
  process.exitCode = await replayCli(
    process.argv.slice(2),
    (command) =>
      command.investigator
        ? localTirionReplay(
            root,
            home,
            processExecutor(home),
            (id) => console.error(`GreenWitness replay: ${id}`),
            command.resumeId,
          )
        : localReplay(root, home, processExecutor(home)),
    console.log,
    console.error,
    [home, root],
  );
}
