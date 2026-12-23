import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { crewId, runNightCrew } from './nightcrew-workflow.js';

export async function nightcrewCli(
  args: string[],
  run = runNightCrew,
  out = console.log,
  err = console.error,
) {
  const resume =
    args.length === 2 && args[0] === '--resume'
      ? crewId.safeParse(args[1]).data
      : undefined;
  const dryRun = args.length === 1 && args[0] === '--dry-run';
  if (args.length && !dryRun && !resume) {
    err('Usage: npm run nightcrew -- [--dry-run | --resume <run-id>]');
    return 2;
  }
  try {
    const result = await run({
      root: process.cwd(),
      home: homedir(),
      dryRun,
      ...(resume ? { resume } : {}),
      onStart: (id) => out(`Night Crew run: ${id}`),
    });
    out(`${result.status}${result.reason ? `: ${result.reason}` : ''}`);
    const verifiedDryRun = result.dryRun && result.rounds[0]?.witness?.passed;
    return result.status === 'budget_exceeded' ||
      (result.status === 'needs_human' && !verifiedDryRun)
      ? 1
      : 0;
  } catch {
    err(
      'Night Crew could not finish. Check the run ID, active process and saved evidence.',
    );
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await nightcrewCli(process.argv.slice(2));
