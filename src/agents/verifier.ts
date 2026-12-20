import { randomUUID } from 'node:crypto';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  validatePatch,
  type CandidatePatch,
  type PatchResult,
} from './engineer-patch.js';
import {
  conditions,
  decideVerdict,
  type Condition,
  type TrialOutcome,
  type Verdict,
  type VerdictInput,
  type VerifierRun,
} from './verifier-verdict.js';
import {
  imageDigest,
  ImageDigestError,
  installRecipe,
  isolatedTestArgs,
  type Execute,
  type ProcessResult,
} from '../runner/replay-engine.js';
import {
  digestSchema,
  redactReplayText,
  sanitizeOutput,
  type ReplayTarget,
} from '../runner/replay-target.js';
import { archiveTag, checked, extractTag } from '../runner/tag-export.js';

type TrialResults = Record<Condition, VerifierRun[]> &
  Pick<VerdictInput, 'patchApplicable'>;
export interface Verification {
  runs: TrialResults;
  verdict: Verdict;
  imageDigest: string | null;
}
interface VerifyOptions {
  execute: Execute;
  target: ReplayTarget;
  workspace: string;
  mirror: string;
  pathsToRedact: readonly string[];
  record: (condition: Condition, runs: readonly VerifierRun[]) => void;
}

const assertions = /\b(?:AssertionError|ERR_ASSERTION)\b/;

function classifyRun(
  result: ProcessResult,
  redactions: readonly string[],
  condition: Condition,
): TrialOutcome {
  const clean = sanitizeOutput(result.output, redactions, Infinity);
  const { exitCode } = result;
  const run = { output: clean.join('\n'), exitCode };
  if (result.interrupted || exitCode === null)
    return { status: 'inconclusive', ...run };
  if (exitCode === 0) return { status: 'pass', ...run };
  if (
    condition === 'B' ||
    (exitCode === 1 && clean.some((line) => assertions.test(line)))
  )
    return { status: 'fail', ...run };
  return { status: 'inconclusive', ...run };
}

function trials(
  { execute, target }: VerifyOptions,
  id: string,
  condition: Condition,
  image: string,
  redactions: readonly string[],
  runs: VerifierRun[],
) {
  for (let repeat = 0; repeat < target.verifier.repeats; repeat++) {
    const name = `greenwitness-${id}-${condition.toLowerCase()}-${repeat + 1}`;
    const startedAt = new Date().toISOString();
    let result: ProcessResult = {
      exitCode: null,
      output: '',
      interrupted: true,
    };
    try {
      result = execute(
        'docker',
        [
          ...isolatedTestArgs(name),
          image,
          'bash',
          '-x',
          target.patchAllowlist.script,
        ],
        target.verifier.timeoutMs,
      );
    } finally {
      const finishedAt = new Date().toISOString();
      runs.push({
        ...classifyRun(result, redactions, condition),
        startedAt,
        finishedAt,
      });
    }
    if (result.interrupted)
      execute('docker', ['container', 'rm', '-f', name], 10_000);
  }
}

function buildImage(
  execute: Execute,
  tags: string[],
  tag: string,
  context: string,
  buildArgs: string[] = [],
) {
  tags.push(tag);
  checked(
    execute,
    'docker',
    ['build', '--pull=false', '--tag', tag, ...buildArgs, context],
    900_000,
  );
  return digestSchema.parse(
    checked(execute, 'docker', [
      'image',
      'inspect',
      '--format',
      '{{.Id}}',
      tag,
    ]).trim(),
  );
}

function prepareVersion(
  options: VerifyOptions,
  directory: string,
  version: 'buggy' | 'fixed',
) {
  const base = join(directory, version);
  mkdirSync(base, { mode: 0o700 });
  const archive = join(base, 'source.tar');
  const source = join(directory, `${version}-source`);
  archiveTag(
    options.execute,
    options.mirror,
    options.target.versions[version],
    archive,
  );
  extractTag(options.execute, archive, source);
  writeFileSync(join(base, 'Dockerfile'), installRecipe);
  return { base, source };
}

function applyPatch(execute: Execute, sources: string[], path: string) {
  const checks = sources.map((source) =>
    execute('git', ['-C', source, 'apply', '--check', path], 30_000),
  );
  if (
    checks.some(
      (result) =>
        result.interrupted || (result.exitCode !== 0 && result.exitCode !== 1),
    )
  )
    throw new Error('Patch check did not complete.');
  if (checks.some((result) => result.exitCode === 1)) return false;
  for (const source of sources)
    checked(execute, 'git', ['-C', source, 'apply', path]);
  return true;
}

function overlay(
  directory: string,
  source: string,
  base: string,
  patch: CandidatePatch,
) {
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(
    join(directory, 'Dockerfile'),
    `FROM ${base}\nCOPY --chown=node:node overlay/ /home/node/replay/\n`,
  );
  for (const { path } of patch.files) {
    const dest = join(directory, 'overlay', path);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(source, path), dest);
  }
  return directory;
}

export function verifier(
  patch: Pick<CandidatePatch, 'patch'>,
  options: VerifyOptions,
): Verification {
  const directory = mkdtempSync(join(options.workspace, 'verifier-'));
  const tags: string[] = [];
  const runs: TrialResults = { A: [], B: [], C: [], patchApplicable: true };
  const { execute, target } = options;
  let digest: string | null = null;
  let validated: PatchResult | null = null;
  const id = randomUUID();
  const redactions = [directory, ...options.pathsToRedact];
  const recorded = new Set<Condition>();
  const runCondition = (condition: Condition, image: string) => {
    trials(options, id, condition, image, redactions, runs[condition]);
    options.record(condition, runs[condition]);
    recorded.add(condition);
  };
  try {
    const prefix = `greenwitness-verifier:${id}`;
    const buggy = prepareVersion(options, directory, 'buggy');
    const fixed = prepareVersion(options, directory, 'fixed');
    const path = join(directory, 'candidate.patch');
    writeFileSync(path, patch.patch, { mode: 0o600 });
    const script = join(buggy.source, target.patchAllowlist.script);
    const before = readFileSync(script, 'utf8');
    validated = applyPatch(execute, [buggy.source, fixed.source], path)
      ? validatePatch(
          patch.patch,
          before,
          readFileSync(script, 'utf8'),
          (text) => redactReplayText(text, redactions),
          target.patchAllowlist,
        )
      : null;
    runs.patchApplicable = validated?.status === 'ready';
    if (validated?.status === 'ready') {
      digest = imageDigest(
        checked(execute, 'docker', [
          'image',
          'inspect',
          '--format',
          '{{json .RepoDigests}}',
          target.image,
        ]),
        target,
      );
      const baseArgs = ['--build-arg', `BASE_IMAGE=node@${digest}`];
      const buggyTag = `${prefix}-buggy`;
      const base = buildImage(execute, tags, buggyTag, buggy.base, baseArgs);
      runCondition('A', base);
      const b = buildImage(
        execute,
        tags,
        `${prefix}-b`,
        overlay(join(directory, 'b'), buggy.source, buggyTag, validated),
      );
      runCondition('B', b);
      const fixedTag = `${prefix}-fixed`;
      buildImage(execute, tags, fixedTag, fixed.base, baseArgs);
      const c = buildImage(
        execute,
        tags,
        `${prefix}-c`,
        overlay(join(directory, 'c'), fixed.source, fixedTag, validated),
      );
      runCondition('C', c);
    }
  } catch (error) {
    if (error instanceof ImageDigestError) throw error;
    // A setup/build failure leaves missing repeats; never count it as a test failure.
  } finally {
    try {
      for (const tag of tags.reverse())
        execute('docker', ['image', 'rm', tag], 30_000);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
  for (const condition of conditions)
    if (!recorded.has(condition)) options.record(condition, runs[condition]);
  return {
    runs,
    verdict: decideVerdict(
      runs,
      validated?.status === 'ready'
        ? validated.testEvidence
        : { commands: [], files: [] },
      target.verifier.repeats,
    ),
    imageDigest: digest,
  };
}
