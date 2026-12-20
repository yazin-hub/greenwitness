import { z } from 'zod';
import { redactReplayText } from '../runner/replay-target.js';

export type Version = 'buggy' | 'fixed';
export type Environment = { tz: string; nodeImage: string; lang?: string };
export type Stage = 'A' | 'B';
export type JobSpec = {
  stage: Stage;
  version: Version;
  environment: Environment;
  repeat: number;
};
export type Assertion = {
  name: string;
  expected?: string;
  actual?: string;
  location?: string;
  diagnostic?: string;
};
export type FileResult = {
  file: string;
  status: 'pass' | 'fail';
  assertions: Assertion[];
};
export type Outcome = {
  status: 'pass' | 'fail' | 'inconclusive';
  files: FileResult[];
  diagnostics: string[];
  container?: { exitCode: number | null; tail: string[] };
};
export type Observation = JobSpec & { outcome: Outcome };
export const reportBytes = 16 * 1024 * 1024;
export const zoneSchema = z
  .string()
  .max(100)
  .regex(/^[A-Za-z_+-]+(?:\/[A-Za-z0-9_+-]+)*$/u);
export const versions = ['buggy', 'fixed'] as const;

export function matrix(
  stage: Stage,
  zones: string[],
  images: string[],
  failed: string[] = [],
  limit?: number,
): JobSpec[] {
  const priority = new Set(failed);
  const sorted = [...new Set(zones)]
    .sort()
    .sort((a, b) => Number(priority.has(b)) - Number(priority.has(a)));
  return sorted.slice(0, limit).flatMap((tz) =>
    images.flatMap((nodeImage) =>
      versions.map((version) => ({
        stage,
        version,
        environment: { tz, nodeImage },
        repeat: 0,
      })),
    ),
  );
}

export function parseJson(text?: string): unknown {
  try {
    return text === undefined ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}

const values = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const assertionSchema = z.object({
  fullName: z.string(),
  status: z.string(),
  failureMessages: z.array(z.string()).default([]),
  location: z
    .object({
      line: z.number().int().positive(),
      column: z.number().int().nonnegative(),
    })
    .nullable()
    .optional(),
  expected: values.optional(),
  actual: values.optional(),
});
const reportSchema = z.object({
  success: z.boolean(),
  testResults: z
    .array(
      z.object({
        name: z.string(),
        status: z.enum(['passed', 'failed']),
        message: z.string().default(''),
        assertionResults: z.array(assertionSchema),
      }),
    )
    .min(1),
});
const sourceRoot = '/home/node/replay/';
const sourcePath = /^(?:[\w.@+-]+\/)*[\w@+-][\w.@+-]*$/u;

export function inconclusive(reason: string): Outcome {
  return { status: 'inconclusive', files: [], diagnostics: [reason] };
}

function assertionDetails(
  entry: z.infer<typeof assertionSchema>,
  file: string,
  clean: (text: string, limit: number) => string,
  redact: (text: string, limit: number) => string,
): Assertion {
  const raw = (entry.failureMessages[0] ?? '').slice(0, 8192);
  const frame = /\/home\/node\/replay\/([\w./@+-]+:\d+:\d+)/u.exec(raw)?.[1];
  const location =
    frame ??
    (entry.location
      ? `${file}:${entry.location.line}:${entry.location.column}`
      : undefined);
  const diff =
    /^- Expected\s*\n\+ Received\s*\n+(?:- (.+))\n(?:\+ (.+))/mu.exec(raw);
  const expression =
    /\bexpected (.+?) to (?:deeply )?(?:equal|be) (.+?)(?: \/\/ .*)?$/imu.exec(
      raw,
    );
  const expected =
    entry.expected === undefined
      ? (diff?.[1] ?? expression?.[2])
      : String(entry.expected);
  const actual =
    entry.actual === undefined
      ? (diff?.[2] ?? expression?.[1])
      : String(entry.actual);
  return {
    name: clean(entry.fullName, 200),
    ...(location === undefined ? {} : { location: redact(location, 240) }),
    ...(expected === undefined ? {} : { expected: clean(expected, 240) }),
    ...(actual === undefined ? {} : { actual: clean(actual, 240) }),
    ...(raw ? { diagnostic: clean(raw, 700) } : {}),
  };
}

export function parseReport(
  text: string | undefined,
  exitCode: number | null,
  paths: string[] = [],
  target?: string,
): Outcome {
  if (!text || Buffer.byteLength(text) > reportBytes)
    return inconclusive('Missing or oversized Vitest JSON report.');
  const report = reportSchema.safeParse(parseJson(text));
  if (!report.success)
    return inconclusive('Unreadable or invalid Vitest JSON report.');
  const diagnostics: string[] = [];
  let remaining = 24_000;
  const redact = (value: string, max: number) =>
    redactReplayText(value.slice(0, 8192), [sourceRoot, ...paths]).slice(
      0,
      max,
    );
  const clean = (value: string, max: number) => {
    const result = redact(value, Math.min(max, remaining));
    remaining -= Buffer.byteLength(result);
    remaining = Math.max(remaining, 0);
    return result;
  };
  const files: FileResult[] = [];
  const seen = new Set<string>();
  for (const entry of report.data.testResults) {
    const file = entry.name.startsWith(sourceRoot)
      ? entry.name.slice(sourceRoot.length)
      : entry.name;
    if (!sourcePath.test(file) || file.length > 300 || seen.has(file))
      return inconclusive('Unexpected Vitest report file path.');
    seen.add(file);
    const failures = entry.assertionResults.filter(
      (test) => test.status === 'failed',
    );
    if (entry.status === 'passed' && failures.length)
      return inconclusive('Inconsistent Vitest assertion status.');
    // Vitest 0.34's file status only counts failed tests, not collection errors.
    const failed =
      entry.status === 'failed' ||
      (!report.data.success && !!entry.message.trim());
    files.push({
      file,
      status: failed ? 'fail' : 'pass',
      assertions: failures.map((test) =>
        assertionDetails(test, file, clean, redact),
      ),
    });
    if (failed && entry.message && diagnostics.length < 16)
      diagnostics.push(clean(entry.message, 500));
  }
  if (target && (files.length !== 1 || !seen.has(target)))
    return inconclusive('Targeted Vitest report did not match the test file.');
  const failed = files.some((file) => file.status === 'fail');
  if (
    failed
      ? exitCode !== 1 || report.data.success
      : exitCode !== 0 || !report.data.success
  )
    return inconclusive('Vitest exit and report do not agree.');
  return { status: failed ? 'fail' : 'pass', files, diagnostics };
}

type Classification =
  'candidate_regression' | 'brittle_or_drift' | 'fixed_only_failure';
type Signature = [string, string[]][];
function classifyPair(
  buggy?: FileResult['status'],
  fixed?: FileResult['status'],
): Classification | undefined {
  if (!buggy || !fixed) return;
  if (buggy === 'fail')
    return fixed === 'fail' ? 'brittle_or_drift' : 'candidate_regression';
  if (fixed === 'fail') return 'fixed_only_failure';
}

type FilePairs = Map<string, Partial<Record<Version, FileResult['status']>>>;
type Evidence = {
  environment: Environment;
  stages: Map<Stage, FilePairs>;
  failures: Map<string, Set<string>>;
  incomplete: boolean;
};

function addObservation(evidence: Evidence, job: Observation) {
  if (job.outcome.status === 'inconclusive') evidence.incomplete = true;
  const stage = evidence.stages.get(job.stage) ?? new Map();
  evidence.stages.set(job.stage, stage);
  for (const file of job.outcome.files) {
    const pair = stage.get(file.file) ?? {};
    if (pair[job.version] !== 'fail') pair[job.version] = file.status;
    stage.set(file.file, pair);
    if (file.status !== 'fail') continue;
    const locations = evidence.failures.get(file.file) ?? new Set<string>();
    for (const assertion of file.assertions)
      if (assertion.location) locations.add(assertion.location);
    evidence.failures.set(file.file, locations);
  }
}

function* classifyFiles({ environment, stages }: Evidence) {
  for (const [stage, files] of stages) {
    for (const [file, pair] of files) {
      const classification = classifyPair(pair.buggy, pair.fixed);
      if (classification) yield { environment, stage, file, classification };
    }
  }
}

export function analyze(observations: Iterable<Observation>) {
  const environments = new Map<string, Evidence>();
  for (const job of observations) {
    const key = JSON.stringify([
      job.environment.tz,
      job.environment.nodeImage,
      job.environment.lang,
    ]);
    const evidence = environments.get(key) ?? {
      environment: job.environment,
      stages: new Map(),
      failures: new Map(),
      incomplete: false,
    };
    addObservation(evidence, job);
    environments.set(key, evidence);
  }
  const classifications = [];
  const incompleteEnvironments = [];
  const signatures = new Map<
    string,
    { signature: Signature; environments: Environment[] }
  >();
  for (const evidence of environments.values()) {
    const { environment, failures, incomplete } = evidence;
    classifications.push(...classifyFiles(evidence));
    if (incomplete) incompleteEnvironments.push(environment);
    if (incomplete && !failures.size) continue;
    const signature: Signature = [...failures.keys()]
      .sort()
      .map((file) => [file, [...failures.get(file)!].sort()]);
    const key = JSON.stringify(signature);
    const group = signatures.get(key) ?? { signature, environments: [] };
    group.environments.push(environment);
    signatures.set(key, group);
  }
  return {
    classifications,
    signatures: [...signatures.values()],
    incompleteEnvironments,
  };
}

const orderSchema = z.strictObject({
  order: z.array(z.number().int().positive()),
});
export function plannerOrder(
  text: string,
  queued: number[],
): number[] | undefined {
  const result = orderSchema.safeParse(parseJson(text));
  if (!result.success) return;
  const { order } = result.data;
  const ids = new Set(order);
  if (
    order.length === queued.length &&
    ids.size === queued.length &&
    queued.every((id) => ids.has(id))
  )
    return order;
}

export function budgetReason(
  used: { calls: number; tokens: number; elapsedMs: number; unknown: number },
  max: { calls: number; tokens: number; wallMs: number },
): string | undefined {
  if (used.calls >= max.calls) return 'calls';
  if (used.tokens >= max.tokens) return 'tokens';
  if (used.elapsedMs >= max.wallMs) return 'wall-clock';
  if (used.unknown > 0) return 'unreported usage';
}
