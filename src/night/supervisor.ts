import { fork } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import type { NightStore } from '../storage/night-store.js';
import { exportNight } from './artifacts.js';
import { cleanupContainer, type Command } from './containers.js';
import type { NightPaths } from './run.js';

export type WorkerExit = {
  code: number | null;
  signal?: NodeJS.Signals | null;
};
export type Launch = (id: string, signal: AbortSignal) => Promise<WorkerExit>;

export function startWorker(script: string): Launch {
  return (id, signal) =>
    new Promise((resolve) => {
      const child = fork(script, ['--worker', id], {
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      });
      let escalation: NodeJS.Timeout | undefined;
      function stop() {
        child.kill('SIGTERM');
        escalation = setTimeout(() => child.kill('SIGKILL'), 5000);
      }
      function finished(result: WorkerExit) {
        clearTimeout(escalation);
        signal.removeEventListener('abort', stop);
        resolve(result);
      }
      child.once('error', () => finished({ code: null }));
      child.once('exit', (code, signal) => finished({ code, signal }));
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
    });
}

export async function supervise(options: {
  store: NightStore;
  id: string;
  paths: NightPaths;
  command: Command;
  launch: Launch;
  maxRestarts: number;
  signal: AbortSignal;
  resume: boolean;
  backoff?: (ms: number) => Promise<unknown>;
}) {
  const { store, id, paths, command, launch, maxRestarts, signal, resume } =
    options;
  async function cleanup() {
    for (const job of store.running(id)) {
      try {
        await cleanupContainer(command, id, job, paths.scratch);
      } catch {
        store.event(id, 'cleanup_failure', {
          job: job.id,
          attempt: job.attempts,
        });
      }
    }
  }
  async function recover(reason: string) {
    await cleanup();
    const again = store.restart(id, reason, maxRestarts);
    exportNight(store, id, paths.directory, !again);
    return again;
  }
  if (store.night(id).status !== 'running')
    return store.night(id).status === 'completed' ? 0 : 1;
  if (resume && !(await recover('manual resume'))) return 1;
  while (!signal.aborted) {
    let result: WorkerExit;
    try {
      result = await launch(id, signal);
    } catch {
      result = { code: null };
    }
    if (store.night(id).status !== 'running') {
      exportNight(store, id, paths.directory, true);
      return store.night(id).status === 'completed' ? 0 : 1;
    }
    const reason = signal.aborted
      ? 'supervisor received stop signal'
      : result.signal
        ? `worker signal ${result.signal}`
        : `worker exit ${result.code ?? 'without status'}`;
    if (signal.aborted) {
      // Leave running rows intact for recovery, including their cleanup coordinates.
      await cleanup();
      store.event(id, 'supervisor_stop', { reason });
      exportNight(store, id, paths.directory);
      break;
    }
    if (!(await recover(reason))) return 1;
    await (
      options.backoff ??
      ((ms) => delay(ms, undefined, { signal }).catch(() => undefined))
    )(Math.min(30_000, 1000 * store.night(id).restarts));
  }
  return 130;
}
