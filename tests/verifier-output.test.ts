import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { validatePatch } from '../src/agents/engineer-patch.js';
import {
  decideVerdict,
  type TrialOutcome,
  type VerdictInput,
} from '../src/agents/verifier-verdict.js';
import { classifyBugFailure } from '../src/agents/verifier-output.js';

const file = 'test/dst/getISOWeek.ts';
const command = `env TZ=America/New_York npx tsx ./${file}`;
const evidence = { commands: [command], files: [file] };
const trace = `+ ${command}`;
const frame = `    at assert ([home]/replay/${file}:6:8)`;
const failure = `AssertionError [ERR_ASSERTION]: Failure\n${frame}\n  actual: 16,\n  expected: 17,`;

it.each([
  ['valid assertion', `${trace}\n${failure}`, null],
  [
    'unrelated assertion after banner',
    `+ echo getISOWeek\n${trace}\n${failure.replace(frame, '    at other (/replay/test/unrelated.ts:1:1)')}`,
    'failure_not_in_patch_test',
  ],
  [
    'upstream trace (even if the frame names the added test)',
    `${trace}\n+ env TZ=UTC npx tsx ./test/dst/upstream.ts\n${failure}`,
    'failure_not_in_patch_test',
  ],
  [
    'trace after the assertion indicates it was not the terminal failure',
    `${trace}\n${failure}\n+ echo finished`,
    'failure_not_in_patch_test',
  ],
  [
    'no assertion',
    `${trace}\n${frame}\n  actual: 16,\n  expected: 17,`,
    'failure_unrelated',
  ],
  [
    'no expected value',
    `${trace}\n${failure.replace('expected: 17,', 'expected:')}`,
    'failure_unrelated',
  ],
  [
    'not a stack frame',
    `${trace}\n${failure.replace(frame, `log: ${file}:6:8`)}`,
    'failure_not_in_patch_test',
  ],
  [
    'assertion before the traced command',
    `${failure}\n${trace}`,
    'failure_not_in_patch_test',
  ],
  ...[
    'ERR_MODULE_NOT_FOUND',
    'Cannot find module',
    'SyntaxError',
    'TypeError',
    'ReferenceError',
    'Process timed out.',
    'TimeoutError',
    'Killed',
    'SIGKILL',
  ].map(
    (marker) =>
      [
        marker,
        `${trace}\n${failure}\n${marker}`,
        'infrastructure_error',
      ] as const,
  ),
] as const)('classifies %s', (_description, output, reason) => {
  expect(classifyBugFailure(output, evidence)).toBe(reason);
});

it('recognizes all three committed B failure outputs without editing the evidence', () => {
  const artifact = new URL(
    '../runs/sanitized/phase7-41d8f484-f38b-4137-b64a-a86cc7ccc99d.json',
    import.meta.url,
  );
  const saved = JSON.parse(readFileSync(artifact, 'utf8')) as {
    rounds: {
      patchPath: string;
      verification: {
        runs: Record<'A' | 'B' | 'C', Omit<TrialOutcome, 'exitCode'>[]>;
        verdict: unknown;
      };
    }[];
  };
  const round = saved.rounds[0]!;
  const patch = readFileSync(
    new URL(`../${round.patchPath}`, import.meta.url),
    'utf8',
  );
  const script = patch.split(/^diff --git /mu)[1]!;
  const before = script
    .split('\n')
    .find((line) => line.startsWith('-echo '))!
    .slice(1);
  const after = script
    .split('\n')
    .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
    .map((line) => line.slice(1))
    .join('\n');
  const validated = validatePatch(patch, before, after, (text) => text);
  expect(validated.status).toBe('ready');
  if (validated.status !== 'ready') return;
  const runs: VerdictInput = { patchApplicable: true, A: [], B: [], C: [] };
  for (const key of ['A', 'B', 'C'] as const) {
    // The historical verifier wrote pass only for exit 0 and fail only for exit 1.
    runs[key] = round.verification.runs[key].map((run) => ({
      ...run,
      exitCode: run.status === 'pass' ? 0 : 1,
    }));
  }
  expect(decideVerdict(runs, validated.testEvidence, 3)).toEqual(
    round.verification.verdict,
  );
});
