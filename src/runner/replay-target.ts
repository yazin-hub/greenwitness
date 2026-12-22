import { z } from 'zod';
import { dateFnsFunctionTarget } from './date-fns-target.js';

export { dateFnsFunctionTarget } from './date-fns-target.js';

export const shaSchema = z.string().regex(/^[0-9a-f]{40}$/);
export const digestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const version = z.object({
  tag: z.string().regex(/^v\d+\.\d+\.\d+$/),
  sha: shaSchema,
});
const replayTargetBase = z.object({
  id: z.string().regex(/^date-fns-[a-z][a-z0-9]*$/u),
  repo: z.literal('https://github.com/date-fns/date-fns'),
  versions: z.object({ buggy: version, fixed: version }),
  fix: shaSchema,
  testFile: z.string().regex(/^src\/[A-Za-z][A-Za-z0-9]*\/test\.ts$/u),
  zones: z.array(z.string()),
  repeats: z.literal(3),
  image: z.string(),
  expectedImageDigest: digestSchema,
});

export const replayTargetSchema = replayTargetBase.extend({
  functionName: z.string(),
  evidenceFiles: z.array(z.string()),
  engineerFiles: z.array(z.string()),
  patchAllowlist: z.object({
    script: z.string(),
    testDirectory: z.string(),
    maxChangedLines: z.number().int().positive(),
  }),
  verifier: z.object({
    repeats: z.number().int().positive(),
    timeoutMs: z.number().int().positive(),
  }),
});

export const replayTarget = replayTargetSchema.parse(
  dateFnsFunctionTarget('getISOWeek'),
);

export type ReplayTarget = z.infer<typeof replayTargetSchema>;

// Checkpoints written before pinning still describe the runtime they actually used.
export const recordedReplayTargetSchema = z.union([
  replayTargetSchema,
  replayTargetBase,
  replayTargetBase.omit({ expectedImageDigest: true }).extend({
    image: z.literal('node:20-bookworm-slim'),
  }),
]);
export const replayRunSchema = z.object({
  version: z.enum(['buggy', 'fixed']),
  tag: z.string(),
  sha: shaSchema,
  tz: z.string(),
  repeat: z.number(),
  exitCode: z.number().nullable(),
  durationMs: z.number(),
  startedAt: z.string(),
  finishedAt: z.string(),
  imageDigest: digestSchema,
  testImageId: digestSchema,
  outcome: z.enum(['pass', 'fail', 'inconclusive']),
  output: z.array(z.string()),
});
export type ReplayRun = z.infer<typeof replayRunSchema>;

export const replayCellSchema = z.object({
  version: replayRunSchema.shape.version,
  tz: z.string(),
  pass: z.number(),
  fail: z.number(),
  inconclusive: z.number(),
  complete: z.boolean(),
});

export function summarize(
  target: Pick<ReplayTarget, 'zones' | 'repeats'>,
  runs: ReplayRun[],
  selectedZones: readonly string[] = ['America/New_York'],
) {
  const matrix = (['buggy', 'fixed'] as const).flatMap((version) =>
    target.zones.map((tz) => {
      const cell = runs.filter(
        (run) => run.version === version && run.tz === tz,
      );
      const pass = cell.filter((run) => run.outcome === 'pass').length;
      const fail = cell.filter((run) => run.outcome === 'fail').length;
      const complete =
        cell.length === target.repeats &&
        new Set(cell.map((run) => run.repeat)).size === target.repeats;
      return {
        version,
        tz,
        pass,
        fail,
        inconclusive: cell.length - pass - fail,
        complete,
      };
    }),
  );
  const exposedZones = matrix
    .filter(
      (cell) =>
        cell.version === 'buggy' &&
        cell.tz !== 'UTC' &&
        selectedZones.includes(cell.tz) &&
        cell.complete &&
        cell.fail === target.repeats,
    )
    .map((cell) => cell.tz);
  const reproduced =
    exposedZones.length > 0 &&
    matrix.every(
      (cell) =>
        cell.complete &&
        ((cell.version !== 'fixed' && cell.tz !== 'UTC') ||
          cell.pass === target.repeats),
    ) &&
    target.zones.includes('UTC');
  return {
    matrix,
    exposedZones: reproduced ? exposedZones : [],
    reproduced,
    verdict: reproduced
      ? 'CI blind spot reproduced'
      : 'CI blind spot not reproduced under the configured criteria',
  };
}

export function verifySha(tag: string, output: string, expected: string) {
  const actual = shaSchema.safeParse(output.trim());
  if (!actual.success || actual.data !== expected)
    throw new Error(`Commit verification failed for ${tag}.`);
  return actual.data;
}

export function redactReplayText(output: string, paths: readonly string[]) {
  const ansi = new RegExp(
    `${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`,
    'gu',
  );
  let text = output.replaceAll(ansi, '').replaceAll('\r', '\n');
  for (const home of paths)
    if (home.length > 1) text = text.replaceAll(home, '[path]');
  const controls = new RegExp(
    `[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(11)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]`,
    'gu',
  );
  return text
    .replaceAll(controls, '')
    .replaceAll(/(?:\/Users\/|\/home\/)[\w.-]+|\/root(?=\/|\b)/gu, '[home]')
    .replaceAll(/(https?:\/\/)[^\s/@]+@/giu, '$1[redacted]@')
    .replaceAll(
      /-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gu,
      '[redacted key]',
    )
    .replaceAll(
      /\b(?:authorization|bearer|basic)(?:\s*[:=])?\s+(?:(?:bearer|basic)\s+)?[^\s]+/giu,
      '[redacted authorization]',
    )
    .replaceAll(
      /(\b[\w-]*(?:token|secret|password|passwd|api[_-]?key|credential)[\w-]*["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;&]+)/giu,
      '$1[redacted]',
    )
    .replaceAll(
      /\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|npm_[A-Za-z0-9]+|sk-[A-Za-z0-9_-]{12,}|AKIA[A-Z0-9]{16})\b/gu,
      '[redacted]',
    );
}

export function sanitizeOutput(
  output: string,
  paths: readonly string[],
  lineLimit = 40,
) {
  return redactReplayText(output, paths)
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .slice(-lineLimit)
    .map((line) => line.slice(0, 500));
}

export function classify(
  exitCode: number | null,
  output: string,
): ReplayRun['outcome'] {
  const lines = sanitizeOutput(output, []);
  if (
    exitCode === 0 &&
    lines.some((line) => /^\s*Test Files\s+1 passed\b/u.test(line)) &&
    lines.some((line) => /^\s*Tests\s+\d+ passed\b/u.test(line))
  )
    return 'pass';
  if (
    exitCode === 1 &&
    lines.some((line) => /^\s*Test Files\s+1 failed\b/u.test(line)) &&
    lines.some((line) => /^\s*Tests\s+\d+ failed\b/u.test(line))
  )
    return 'fail';
  return 'inconclusive';
}
