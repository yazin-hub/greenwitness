import type { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import type { JsonObject } from '@future-agi/omega-core';
import { investigate, type Command } from './investigation.js';

interface Cli {
  run: (command: Command) => Promise<JsonObject>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

function parseCommand(args: readonly string[]): Command {
  if (args.length === 0) return { mode: 'start' };
  const [option, id] = args;
  if (
    args.length !== 2 ||
    !id?.trim() ||
    (option !== '--resume' && option !== '--status')
  ) {
    throw new Error(
      'Usage: npm run investigate -- [--resume <run-id> | --status <run-id>]',
    );
  }
  return { mode: option === '--resume' ? 'resume' : 'status', id };
}

export async function runInvestigationCli(
  args: readonly string[],
  cli: Cli,
): Promise<number> {
  try {
    const command = parseCommand(args);
    const result = await cli.run(command);
    if (command.mode !== 'status') {
      cli.stderr(`${result.outcome}: ${result.reason}`);
      const coverage = result.coverage;
      if (coverage && typeof coverage === 'object' && !Array.isArray(coverage))
        cli.stderr(`Lines covered: ${coverage.covered}/${coverage.lines}`);
      if (Array.isArray(result.candidates)) {
        for (const candidate of result.candidates) {
          if (
            candidate &&
            typeof candidate === 'object' &&
            !Array.isArray(candidate) &&
            Array.isArray(candidate.uncovered)
          )
            cli.stderr(
              `  ${candidate.file}: ${candidate.uncovered.length} uncovered lines`,
            );
        }
      }
    }
    cli.stdout(JSON.stringify(result, null, 2));
    return command.mode !== 'status' &&
      (result.outcome === 'baseline-failed' ||
        result.outcome === 'inconclusive')
      ? 1
      : 0;
  } catch (error) {
    cli.stderr(
      `GreenWitness: ${error instanceof Error ? error.message : 'Investigation failed.'}`,
    );
    return 1;
  }
}

export async function startInvestigationCli(
  args: readonly string[],
  output: Pick<Cli, 'stdout' | 'stderr'>,
  signals: Pick<EventEmitter, 'on' | 'off'>,
  run = investigate,
) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signals.on('SIGINT', cancel);
  signals.on('SIGTERM', cancel);
  try {
    return await runInvestigationCli(args, {
      ...output,
      run: (command) =>
        run(
          {
            root,
            directory: join(root, '.local', 'investigation'),
            onStart: (id) => output.stderr(`GreenWitness investigation: ${id}`),
            signal: controller.signal,
          },
          command,
        ),
    });
  } finally {
    signals.off('SIGINT', cancel);
    signals.off('SIGTERM', cancel);
  }
}

if (import.meta.main) {
  process.exitCode = await startInvestigationCli(
    process.argv.slice(2),
    { stdout: console.log, stderr: console.error },
    process,
  );
}
