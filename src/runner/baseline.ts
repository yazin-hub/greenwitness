import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { restrictedEnvironment } from './repository.js';

const resultSchema = z.object({
  status: z.enum(['passed', 'failed']),
  exitCode: z.number().nullable(),
  signal: z.string().nullable(),
  diagnostics: z.array(z.string()),
});

export type Baseline = z.infer<typeof resultSchema> & { reportPath: string };

export async function runBaseline(
  root: string,
  stateDirectory: string,
): Promise<Baseline> {
  const directory = mkdtempSync(join(stateDirectory, 'baseline-'));
  const reportPath = join(directory, 'coverage', 'lcov.info');
  const source = import.meta.url.endsWith('.ts');
  const worker = fileURLToPath(
    new URL(
      source ? './baseline-process.ts' : './baseline-process.js',
      import.meta.url,
    ),
  );
  const result = await new Promise<{
    status: number | null;
    signal: string | null;
    stdout: string;
  }>((resolve) => {
    const child = spawn(
      process.execPath,
      [
        ...(source ? ['--import', import.meta.resolve('tsx')] : []),
        worker,
        directory,
      ],
      {
        cwd: root,
        detached: true,
        env: {
          ...restrictedEnvironment(),
          HOME: directory,
          GREENWITNESS_BASELINE: '1',
          NO_COLOR: '1',
        },
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    const deadline = setTimeout(() => child.kill('SIGTERM'), 135_000);
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.length > 64 * 1024) {
        stdout = '';
        child.kill('SIGTERM');
      }
    });
    child.on('error', () => {
      stdout = '';
    });
    child.on('close', (status, signal) => {
      clearTimeout(deadline);
      resolve({ status, signal, stdout });
    });
  });
  if (!result.signal && result.status === 0) {
    try {
      return { ...resultSchema.parse(JSON.parse(result.stdout)), reportPath };
    } catch {
      /* A malformed worker receipt is a baseline failure. */
    }
  }
  return {
    status: 'failed',
    exitCode: null,
    signal: result.signal,
    diagnostics: ['Baseline supervisor did not produce a valid receipt.'],
    reportPath,
  };
}
