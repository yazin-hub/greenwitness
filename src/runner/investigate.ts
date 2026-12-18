import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { investigate } from './investigation.js';

try {
  const [option, id, ...extra] = process.argv.slice(2);
  if (
    option !== undefined &&
    ((option !== '--resume' && option !== '--status') || !id || extra.length)
  )
    throw new Error(
      'Usage: npm run investigate -- [--resume <run-id> | --status <run-id>]',
    );
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const result = await investigate(
    {
      root,
      directory: join(root, '.local', 'investigation'),
      onStart: (runId) => console.error(`GreenWitness investigation: ${runId}`),
    },
    option === undefined
      ? { mode: 'start' }
      : { mode: option === '--resume' ? 'resume' : 'status', id: id! },
  );
  if (option !== '--status') {
    console.error(`${result.outcome}: ${result.reason}`);
    const coverage = result.coverage;
    if (coverage && typeof coverage === 'object' && !Array.isArray(coverage))
      console.error(`Lines covered: ${coverage.covered}/${coverage.lines}`);
    if (Array.isArray(result.candidates))
      for (const candidate of result.candidates) {
        if (
          candidate &&
          typeof candidate === 'object' &&
          !Array.isArray(candidate) &&
          Array.isArray(candidate.uncovered)
        )
          console.error(
            `  ${candidate.file}: ${candidate.uncovered.length} uncovered lines`,
          );
      }
    if (
      result.outcome === 'baseline-failed' ||
      result.outcome === 'inconclusive'
    )
      process.exitCode = 1;
  }
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(
    `GreenWitness: ${error instanceof Error ? error.message : 'Investigation failed.'}`,
  );
  process.exitCode = 1;
}
