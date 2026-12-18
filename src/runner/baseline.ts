import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  failedReceipt,
  killOwnedGroup,
  observeChild,
  receiptSchema,
  type Receipt,
} from './baseline-process.js';
import { stateRoot } from './baseline-state.js';
import { restrictedEnvironment } from './toolchain.js';

export type Baseline = Receipt & { reportPath: string };

export function supervisorReceipt(
  result: Awaited<ReturnType<typeof observeChild>>,
): Receipt {
  if (result.failure) return failedReceipt(result.failure, result.signal);
  // The worker flushes its receipt and kills its private group before the lock
  // is released. A signal without a valid receipt is still a failed baseline.
  if (result.signal === 'SIGKILL') {
    try {
      return receiptSchema.parse(JSON.parse(result.stdout));
    } catch {
      /* A malformed worker receipt is a baseline failure. */
    }
  }
  return failedReceipt(
    'Baseline supervisor did not produce a valid receipt.',
    result.signal,
  );
}

export async function runBaseline(
  root: string,
  stateDirectory: string,
  signal?: AbortSignal,
): Promise<Baseline> {
  const state = stateRoot(stateDirectory);
  const directory = mkdtempSync(join(state, 'baseline-'));
  const reportPath = join(directory, 'coverage', 'lcov.info');
  const source = import.meta.url.endsWith('.ts');
  const worker = fileURLToPath(
    new URL(
      source ? './baseline-worker.ts' : './baseline-worker.js',
      import.meta.url,
    ),
  );
  const result = await observeChild(
    () => {
      const child = spawn(
        process.execPath,
        [...(source ? ['--import', import.meta.resolve('tsx')] : []), worker],
        {
          cwd: state,
          detached: true,
          env: {
            ...restrictedEnvironment(),
            HOME: directory,
            GREENWITNESS_BASELINE: '1',
            NO_COLOR: '1',
          },
          stdio: ['ignore', 'pipe', 'ignore', 'ipc'],
        },
      );
      child.send({ root: resolve(root), attempt: basename(directory) });
      return child;
    },
    {
      label: 'Baseline supervisor',
      deadlineMs: 135_000,
      killGraceMs: 2_000,
      outputLimit: 64 * 1024,
      signal,
      hardKill: (child, exited) => {
        if (!exited) killOwnedGroup(child.pid);
      },
    },
  );
  return { ...supervisorReceipt(result), reportPath };
}
