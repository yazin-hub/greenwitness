import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { z } from 'zod';
import { baselineAttempt, openStateLock } from './baseline-state.js';
import {
  restrictedEnvironment,
  vitestEntrypoint,
  VitestValidationError,
} from './toolchain.js';

export const receiptSchema = z
  .object({
    status: z.enum(['passed', 'failed']),
    exitCode: z.number().int().min(0).max(255).nullable(),
    signal: z.string().nullable(),
    diagnostics: z.array(z.string()),
  })
  .refine(
    (receipt) =>
      receipt.status === 'failed' ||
      (receipt.exitCode === 0 && receipt.signal === null),
  );

export type Receipt = z.infer<typeof receiptSchema>;

export function failedReceipt(
  diagnostic: string,
  signal: string | null = null,
): Receipt {
  return {
    status: 'failed',
    exitCode: null,
    signal,
    diagnostics: [diagnostic],
  };
}

interface ChildResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  outputTail?: string;
  failure?: string;
}

interface ChildPolicy {
  label: string;
  deadlineMs: number;
  killGraceMs: number;
  outputLimit: number;
  captureTail?: boolean;
  signal?: AbortSignal | undefined;
  hardKill: (child: ChildProcess, exited: boolean) => void;
}

export async function observeChild(
  launch: () => ChildProcess,
  policy: ChildPolicy,
): Promise<ChildResult> {
  const cancelled = `${policy.label} was cancelled.`;
  const launchError = `Could not launch ${policy.label}.`;
  if (policy.signal?.aborted)
    return { exitCode: null, signal: null, stdout: '', failure: cancelled };
  let child: ChildProcess;
  try {
    child = launch();
  } catch (error) {
    if (error instanceof VitestValidationError) {
      // Preserve the missing-command status without claiming a process ran.
      return {
        exitCode: error.reason === 'missing' ? 127 : null,
        signal: null,
        stdout: '',
        failure: error.message,
      };
    }
    return { exitCode: null, signal: null, stdout: '', failure: launchError };
  }
  return new Promise((resolve) => {
    let failure: string | undefined;
    let exited = false;
    let finished = false;
    let bytes = 0;
    const stdout: Buffer[] = [];
    const tailLimit = 64 * 1024;
    let tail = Buffer.alloc(0);
    let escalation: NodeJS.Timeout | undefined;
    let giveUp: NodeJS.Timeout | undefined;
    function finish(exitCode: number | null, signal: NodeJS.Signals | null) {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      clearTimeout(escalation);
      clearTimeout(giveUp);
      policy.signal?.removeEventListener('abort', cancel);
      resolve({
        exitCode,
        signal,
        stdout: Buffer.concat(stdout).toString('utf8'),
        ...(policy.captureTail ? { outputTail: tail.toString('utf8') } : {}),
        ...(failure ? { failure } : {}),
      });
    }
    function stop(reason: string) {
      if (failure || finished) return;
      failure = reason;
      escalation = setTimeout(() => {
        try {
          policy.hardKill(child, exited);
        } catch {
          // A failed signal must not erase the original terminal failure.
        }
        // Do not wait forever for pipe closure after escalation.
        giveUp = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          if (child.connected) child.disconnect();
          child.unref();
          finish(null, null);
        }, policy.killGraceMs);
      }, policy.killGraceMs);
      if (!exited && child.pid !== undefined) {
        try {
          child.kill('SIGTERM');
        } catch {
          // Escalation remains armed if the graceful signal fails.
        }
      }
    }
    function cancel() {
      stop(cancelled);
    }
    function collect(chunk: Buffer, keep: boolean) {
      if (failure || finished) return;
      if (policy.captureTail)
        tail = Buffer.concat([
          tail.subarray(Math.max(0, tail.length + chunk.length - tailLimit)),
          chunk.subarray(-tailLimit),
        ]);
      bytes += chunk.length;
      if (bytes > policy.outputLimit)
        stop(`${policy.label} exceeded its output limit.`);
      else if (keep) stdout.push(chunk);
    }
    const deadline = setTimeout(
      () => stop(`${policy.label} exceeded its timeout.`),
      policy.deadlineMs,
    );
    child.stdout?.on('data', (chunk: Buffer) => collect(chunk, true));
    child.stderr?.on('data', (chunk: Buffer) => collect(chunk, false));
    child.on('error', () => stop(launchError));
    child.once('exit', () => {
      exited = true;
    });
    child.once('close', finish);
    policy.signal?.addEventListener('abort', cancel, { once: true });
    if (policy.signal?.aborted) cancel();
  });
}

export function killOwnedGroup(pid: number | undefined) {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH'))
      throw error;
  }
}

export async function verifyBaseline(
  root: string,
  directory: string,
  signal: AbortSignal,
  hardKill: ChildPolicy['hardKill'],
): Promise<Receipt> {
  const result = await observeChild(
    () =>
      spawn(
        process.execPath,
        [
          vitestEntrypoint(root),
          'run',
          '--coverage',
          '--coverage.reportsDirectory',
          join(directory, 'coverage'),
        ],
        {
          cwd: root,
          shell: false,
          env: {
            ...restrictedEnvironment(),
            HOME: directory,
            GREENWITNESS_BASELINE: '1',
            NO_COLOR: '1',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      ),
    {
      label: 'Baseline subprocess',
      deadlineMs: 120_000,
      killGraceMs: 1_000,
      outputLimit: 1024 * 1024,
      signal,
      hardKill,
    },
  );
  const diagnostics = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\s+/g, ' '))
    .filter((line) =>
      /^(?:Test Files|Tests) (?:(?:\d+ (?:passed|failed|skipped|todo) ?)+)\(\d+\)$/.test(
        line,
      ),
    )
    .slice(-2);
  if (result.failure) diagnostics.push(result.failure);
  if (result.signal)
    diagnostics.push(`Baseline terminated by ${result.signal}.`);
  const passed =
    !result.failure && result.signal === null && result.exitCode === 0;
  if (!passed && diagnostics.length === 0)
    diagnostics.push('Baseline failed without an allowlisted test summary.');
  return {
    status: passed ? 'passed' : 'failed',
    exitCode: result.exitCode,
    signal: result.signal,
    diagnostics,
  };
}

const requestSchema = z.object({ root: z.string(), attempt: z.string() });

export async function runBaselineWorker(
  directory: string,
  input: unknown,
  signal: AbortSignal,
  hardKill: ChildPolicy['hardKill'],
  publish: (receipt: Receipt) => Promise<void>,
) {
  const request = requestSchema.parse(input);
  const attempt = baselineAttempt(directory, request.attempt);
  const lock = openStateLock(directory, 'baseline-lock.sqlite');
  try {
    try {
      lock.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
    } catch {
      await publish(
        failedReceipt(
          'Another baseline supervisor holds the lock, or the lock database is unavailable.',
        ),
      );
      return;
    }
    await publish(
      await verifyBaseline(request.root, attempt, signal, hardKill),
    );
  } finally {
    lock.close();
  }
}
