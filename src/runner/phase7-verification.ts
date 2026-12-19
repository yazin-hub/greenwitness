import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { verifier } from '../agents/verifier.js';
import { ExperimentStore } from '../storage/experiment-store.js';
import { stateRoot } from './baseline-state.js';
import type { Execute } from './replay-engine.js';
import { localReplayInputs } from './replay.js';

interface RerunOptions {
  root: string;
  home: string;
  execute: Execute;
  onStart: (id: string) => void;
}

const sourceReport = z.object({ id: z.uuid(), rounds: z.array(z.unknown()) });

function readArtifact(path: string, error: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile())
    throw new Error(error);
  return readFileSync(path, 'utf8');
}

export function rerunVerification(options: RerunOptions, originalId: string) {
  const { root, home, execute, onStart } = options;
  const sourceRunId = z.uuid().parse(originalId);
  const artifacts = stateRoot(join(root, 'runs', 'sanitized'), true);
  const report = sourceReport.parse(
    JSON.parse(
      readArtifact(
        join(artifacts, `phase7-${sourceRunId}.json`),
        'No saved Phase 7 report for that run ID.',
      ),
    ),
  );
  if (report.id !== sourceRunId)
    throw new Error('Saved Phase 7 report does not match the run ID.');
  const iteration = report.rounds.length;
  if (!iteration)
    throw new Error('The original Phase 7 run has no saved candidate patch.');
  const patch = readArtifact(
    join(artifacts, `phase7-${sourceRunId}-${iteration}.patch`),
    'The latest Phase 7 candidate patch is missing.',
  );
  const local = stateRoot(join(root, '.local'));
  const id = randomUUID();
  const inputs = localReplayInputs(root, home, execute, id);
  try {
    const store = new ExperimentStore(join(local, 'experiments.sqlite'));
    try {
      const evidence = store.phase7();
      evidence.run(sourceRunId);
      onStart(id);
      const verification = verifier(
        { patch },
        {
          ...inputs,
          record: (condition, runs) =>
            evidence.condition(sourceRunId, id, iteration, condition, runs),
        },
      );
      evidence.verdict(sourceRunId, id, iteration, verification.verdict);
      const record = {
        id,
        sourceRunId,
        iteration,
        target: inputs.target,
        verification,
      };
      const file = `phase7-verification-${id}.json`;
      writeFileSync(
        join(artifacts, file),
        `${JSON.stringify(record, null, 2)}\n`,
        { flag: 'wx', mode: 0o600 },
      );
      return { ...record, path: `runs/sanitized/${file}` };
    } finally {
      store.close();
    }
  } finally {
    rmSync(inputs.workspace, { recursive: true, force: true });
  }
}
