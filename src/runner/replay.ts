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
import { ExperimentStore } from '../storage/experiment-store.js';
import { stateRoot } from './baseline-state.js';
import { replay, type Execute } from './replay-engine.js';
import { replayTarget, sanitizeOutput } from './replay-target.js';
import {
  dockerExecutable,
  gitExecutable,
  restrictedEnvironment,
} from './toolchain.js';

type Summary = ReturnType<typeof replay>;
export function replayCli(
  args: string[],
  run: () => { summary: Summary; path: string },
  out: (message: string) => void,
  error: (message: string) => void,
  redactions: string[],
) {
  if (
    args.length !== 2 ||
    args[0] !== '--target' ||
    args[1] !== replayTarget.id
  ) {
    error('Usage: npm run replay -- --target date-fns-isoweek');
    return 2;
  }
  try {
    const { summary, path } = run();
    out('Version | Time zone | Pass | Fail | Inconclusive');
    for (const cell of summary.matrix)
      out(
        `${summary.target.versions[cell.version].tag} | ${cell.tz} | ${cell.pass} | ${cell.fail} | ${cell.inconclusive}`,
      );
    out(summary.verdict);
    out(`Sanitized report: ${path}`);
    return 0;
  } catch (cause) {
    error(
      `GreenWitness replay: ${sanitizeOutput(cause instanceof Error ? cause.message : 'Unexpected replay failure.', redactions).join(' ')}`,
    );
    return 1;
  }
}

export function localReplay(root: string, home: string, execute: Execute) {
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
  const id = randomUUID();
  try {
    const store = new ExperimentStore(
      join(stateRoot(join(root, '.local'), true), 'experiments.sqlite'),
    );
    try {
      const storage = store.replays();
      const summary = replay({
        id,
        target: replayTarget,
        mirror,
        workspace,
        initializeMirror,
        execute,
        pathsToRedact: [workspace, cache, home, root],
        prepare(directory, recipe) {
          mkdirSync(directory, { mode: 0o700 });
          writeFileSync(join(directory, 'Dockerfile'), recipe, {
            flag: 'wx',
            mode: 0o600,
          });
        },
        save: (run) => storage.save(id, replayTarget.id, run),
      });
      const reportDirectory = stateRoot(join(root, 'runs', 'sanitized'), true);
      const filename = `replay-${id}.json`;
      writeFileSync(
        join(reportDirectory, filename),
        `${JSON.stringify(summary, null, 2)}\n`,
        { flag: 'wx', mode: 0o600 },
      );
      return { summary, path: `runs/sanitized/${filename}` };
    } finally {
      store.close();
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

type Launch = (
  executable: string,
  args: string[],
  options: SpawnSyncOptionsWithStringEncoding,
) => SpawnSyncReturns<string>;

export function processExecutor(
  home: string,
  tools = { git: gitExecutable(), docker: dockerExecutable() },
  launch: Launch = spawnSync,
): Execute {
  return (tool, args, timeout) => {
    const result = launch(tools[tool], [...args], {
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
    });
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
  process.exitCode = replayCli(
    process.argv.slice(2),
    () => localReplay(root, home, processExecutor(home)),
    console.log,
    console.error,
    [home, root],
  );
}
