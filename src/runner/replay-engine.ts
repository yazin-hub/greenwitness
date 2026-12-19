import { join } from 'node:path';
import {
  classify,
  digestSchema,
  sanitizeOutput,
  summarize,
  verifySha,
  type ReplayRun,
  type ReplayTarget,
} from './replay-target.js';

export const installRecipe = `ARG BASE_IMAGE
FROM \${BASE_IMAGE}
ADD --chown=node:node source.tar /home/node/replay/
WORKDIR /home/node/replay
RUN chown node:node /home/node/replay
USER node
RUN npm ci --ignore-scripts --no-audit --no-fund && test -f node_modules/vitest/vitest.mjs
`;

export type Tool = 'git' | 'docker' | 'tar';
export interface ProcessResult {
  exitCode: number | null;
  output: string;
  stdout?: string;
  interrupted?: boolean;
}
export type Execute = (
  tool: Tool,
  args: readonly string[],
  timeoutMs: number,
) => ProcessResult;

export function testArgs(id: string, name: string, tz: string, file: string) {
  return [
    ...isolatedTestArgs(name, tz),
    id,
    'npx',
    '--no-install',
    'vitest',
    'run',
    file,
  ];
}

export function isolatedTestArgs(name: string, tz?: string) {
  return [
    'run',
    '--rm',
    '--name',
    name,
    '--pull',
    'never',
    '--network',
    'none',
    '--user',
    '1000:1000',
    '--memory',
    '1536m',
    '--memory-swap',
    '1536m',
    '--pids-limit',
    '256',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    ...(tz === undefined ? [] : ['-e', `TZ=${tz}`]),
    // Prevent Docker's client config from injecting credential-bearing proxy URLs.
    ...[
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'FTP_PROXY',
      'NO_PROXY',
      'ALL_PROXY',
    ].flatMap((key) => ['-e', `${key}=`, '-e', `${key.toLowerCase()}=`]),
  ];
}

export class ImageDigestError extends Error {}

export function imageDigest(output: string, target: ReplayTarget) {
  const { image, expectedImageDigest } = target;
  const absent = `${image} has no verifiable registry digest; expected ${expectedImageDigest}.`;
  let json: unknown;
  try {
    json = JSON.parse(output);
  } catch {
    throw new ImageDigestError(absent);
  }
  const digests = [];
  if (Array.isArray(json))
    for (const reference of json) {
      if (typeof reference !== 'string') continue;
      const match =
        /^(?:node|docker\.io\/library\/node)@(sha256:[0-9a-f]{64})$/.exec(
          reference,
        );
      if (match) digests.push(match[1]);
    }
  if (digests.includes(expectedImageDigest)) return expectedImageDigest;
  throw new ImageDigestError(
    digests.length
      ? `Digest mismatch for ${image}: expected ${expectedImageDigest}, found ${digests.join(', ')}.`
      : absent,
  );
}

function installError(output: string, paths: string[]) {
  const lines = sanitizeOutput(output, paths, Infinity);
  const code = lines.find((line) => /\bnpm (?:error|ERR!) code\s+/i.test(line));
  const path =
    lines.find((line) => /\bnpm (?:error|ERR!) path\s+/i.test(line)) ??
    lines.find((line) => /\bEACCES\b.*(?:\/|\[home\]|\[path\])/.test(line));
  return [...new Set([code, path, ...lines.slice(-4)])]
    .filter(Boolean)
    .join(' ');
}

export interface ReplayOptions {
  id: string;
  executionId?: string;
  target: ReplayTarget;
  mirror: string;
  workspace: string;
  initializeMirror: boolean;
  pathsToRedact: string[];
  prepare: (directory: string, recipe: string) => void;
  execute: Execute;
  save: (run: ReplayRun) => void;
}

export function replay(options: ReplayOptions) {
  const result = runReplayMatrix(options);
  const { matrix, reproduced, verdict } = summarize(result.target, result.runs);
  return { ...result, matrix, reproduced, verdict };
}

export function runReplayMatrix(options: ReplayOptions) {
  const { target, execute, mirror, id, executionId = id } = options;
  const requireSuccess = (
    tool: Tool,
    args: readonly string[],
    timeoutMs: number,
    operation: string,
  ) => {
    const result = execute(tool, args, timeoutMs);
    if (result.exitCode !== 0 || result.interrupted) {
      const detail =
        tool === 'docker' && args[0] === 'build'
          ? installError(result.output, options.pathsToRedact)
          : sanitizeOutput(result.output, options.pathsToRedact)
              .slice(-4)
              .join(' ');
      throw new Error(`${operation} failed. ${detail}`.trim());
    }
    return (result.stdout ?? result.output).trim();
  };
  const docker = (
    args: readonly string[],
    duration: number,
    operation: string,
  ) => requireSuccess('docker', args, duration, operation);
  const git = (args: readonly string[], operation: string) =>
    requireSuccess('git', ['--git-dir', mirror, ...args], 120_000, operation);
  const digest = imageDigest(
    docker(
      ['image', 'inspect', '--format', '{{json .RepoDigests}}', target.image],
      10_000,
      'Local image inspection (pull the documented image first)',
    ),
    target,
  );
  if (options.initializeMirror)
    requireSuccess(
      'git',
      ['init', '--bare', mirror],
      10_000,
      'Git cache initialization',
    );
  const versions = (['buggy', 'fixed'] as const).map((version) => ({
    version,
    ...target.versions[version],
  }));
  git(
    [
      'fetch',
      '--no-tags',
      '--depth=1',
      target.repo,
      ...versions.map(({ tag }) => `refs/tags/${tag}:refs/tags/${tag}`),
    ],
    'Fetching upstream tags',
  );
  for (const { tag, sha } of versions)
    verifySha(
      tag,
      git(['rev-parse', `refs/tags/${tag}^{commit}`], `Resolving ${tag}`),
      sha,
    );
  const runs: ReplayRun[] = [];
  for (const { version, tag, sha } of versions) {
    const directory = join(options.workspace, version);
    options.prepare(directory, installRecipe);
    git(
      [
        'archive',
        '--format=tar',
        '--output',
        join(directory, 'source.tar'),
        sha,
      ],
      `Archiving ${tag}`,
    );
    const imageTag = `greenwitness-replay:${executionId}-${version}`;
    try {
      // Keep build logs available on failure; inspect the successful build for its immutable ID.
      docker(
        [
          'build',
          '--pull=false',
          '--tag',
          imageTag,
          '--build-arg',
          `BASE_IMAGE=node@${digest}`,
          directory,
        ],
        900_000,
        `Installing locked dependencies for ${tag}`,
      );
      const image = digestSchema.parse(
        docker(
          ['image', 'inspect', '--format', '{{.Id}}', imageTag],
          10_000,
          `Inspecting the test image for ${tag}`,
        ),
      );
      for (const tz of target.zones)
        for (let repeat = 1; repeat <= target.repeats; repeat++) {
          const name = `greenwitness-${executionId}-${runs.length + 1}`;
          const startedAt = new Date().toISOString();
          const start = performance.now();
          const result = execute(
            'docker',
            testArgs(image, name, tz, target.testFile),
            90_000,
          );
          const durationMs = Math.round(performance.now() - start);
          const finishedAt = new Date().toISOString();
          const run: ReplayRun = {
            version,
            tag,
            sha,
            tz,
            repeat,
            durationMs,
            startedAt,
            finishedAt,
            exitCode: result.exitCode,
            imageDigest: digest,
            testImageId: image,
            output: sanitizeOutput(result.output, options.pathsToRedact),
            outcome: result.interrupted
              ? 'inconclusive'
              : classify(result.exitCode, result.output),
          };
          if (result.interrupted)
            execute('docker', ['container', 'rm', '-f', name], 10_000);
          runs.push(run);
          options.save(run);
        }
    } finally {
      execute('docker', ['image', 'rm', imageTag], 30_000);
    }
  }
  return { id, target, imageDigest: digest, runs };
}
