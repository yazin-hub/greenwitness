import { spawn } from 'node:child_process';
import {
  chmodSync,
  constants,
  fstatSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { z } from 'zod';
import { killOwnedGroup, observeChild } from '../runner/baseline-process.js';
import { stateRoot } from '../runner/baseline-state.js';
import { isolatedTestArgs } from '../runner/replay-engine.js';
import {
  digestSchema,
  replayTarget,
  verifySha,
  redactReplayText,
  sanitizeOutput,
} from '../runner/replay-target.js';
import {
  dockerExecutable,
  gitExecutable,
  restrictedEnvironment,
} from '../runner/toolchain.js';
import type { NightJob } from '../storage/night-store.js';
import { baseImage, requestedPairs, type NightConfig } from './config.js';
import { reporterCommands, type Pair, type PairEvidence } from './workload.js';
import {
  inconclusive,
  parseJson,
  parseReport,
  reportBytes,
  zoneSchema,
  type Outcome,
} from './logic.js';

export type Command = (
  tool: 'docker' | 'git',
  args: string[],
  timeoutMs: number,
) => Promise<{
  exitCode: number | null;
  stdout: string;
  outputTail?: string;
  failure?: string;
}>;
export type PreparedImage = { id: string; command: string[] };
export class PreflightError extends Error {}

export const command: Command = async (tool, args, timeoutMs) => {
  const env: NodeJS.ProcessEnv = restrictedEnvironment();
  if (tool === 'docker')
    for (const key of [
      'HOME',
      'DOCKER_HOST',
      'DOCKER_CONTEXT',
      'DOCKER_CONFIG',
    ])
      env[key] = process.env[key];
  return observeChild(
    () =>
      spawn(tool === 'docker' ? dockerExecutable() : gitExecutable(), args, {
        detached: true,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    {
      label: tool,
      deadlineMs: timeoutMs,
      killGraceMs: 1000,
      outputLimit: 2 * 1024 * 1024,
      captureTail:
        tool === 'docker' &&
        (args[0] === 'build' || args.includes('--outputFile=/out/report.json')),
      hardKill: (child) => killOwnedGroup(child.pid),
    },
  );
};

function requireHomeScratch(path: string, create = false) {
  const message =
    'Night scratch must be a private directory under your home, on a Docker-shared path.';
  try {
    const fromHome = relative(realpathSync(homedir()), path);
    if (
      !fromHome ||
      fromHome === '..' ||
      fromHome.startsWith(`..${sep}`) ||
      isAbsolute(fromHome) ||
      path.includes(',')
    )
      throw new Error(message);
    return stateRoot(path, create);
  } catch {
    throw new PreflightError(message);
  }
}

export function nightScratch(configuredRoot: string | undefined, id: string) {
  const home = realpathSync(homedir());
  const root = configuredRoot?.startsWith('~/')
    ? resolve(home, configuredRoot.slice(2))
    : resolve(home, configuredRoot ?? '.greenwitness/night-scratch');
  return requireHomeScratch(join(requireHomeScratch(root, true), id), true);
}

export function ensureDisk(path: string, minimumGb: number) {
  const { bavail, bsize } = statfsSync(path);
  const available = (bavail * bsize) / 1024 ** 3;
  if (available < minimumGb)
    throw new PreflightError(
      `Insufficient free disk: ${available.toFixed(2)} GiB; need ${minimumGb} GiB.`,
    );
}

async function required(
  run: Command,
  tool: 'docker' | 'git',
  args: string[],
  message: string,
  timeout = 15_000,
) {
  const result = await run(tool, args, timeout);
  if (result.exitCode !== 0 || result.failure) {
    const detail = sanitizeOutput(
      result.failure ?? result.outputTail ?? result.stdout,
      [homedir()],
    )
      .slice(-3)
      .join(' ')
      .slice(0, 500);
    throw new PreflightError(detail ? `${message} ${detail}` : message);
  }
  return result.stdout.trim();
}

export async function preflight(
  run: Command,
  config: NightConfig,
  directory: string,
  mirrorPath: string,
  scratch: string,
  previous: PairEvidence[] = [],
) {
  requireHomeScratch(scratch, true);
  ensureDisk(directory, config.minFreeGb);
  ensureDisk(scratch, config.minFreeGb);
  await required(
    run,
    'docker',
    ['info', '--format', '{{.ServerVersion}}'],
    'Docker is not reachable. Start the local Docker engine and check access.',
  );
  let mirror: string;
  try {
    mirror = stateRoot(mirrorPath);
  } catch {
    throw new PreflightError(
      'date-fns cache missing or inaccessible; populate it with the historical replay first.',
    );
  }
  const images = new Map<string, Promise<string>>();
  const tags = new Map<string, Promise<void>>();
  const pairs: PairEvidence[] = [];
  for (const spec of requestedPairs(config)) {
    const prior = previous.find(
      ({ version, node }) => version === spec.version && node === spec.node,
    );
    if (prior?.status === 'unsupported') {
      pairs.push(prior);
      continue;
    }
    let nodeImage = prior?.nodeImage ?? '';
    try {
      const resolveImage =
        images.get(spec.node) ?? pinNode(run, nodeImage || spec.node);
      images.set(spec.node, resolveImage);
      nodeImage = await resolveImage;
      const verify =
        tags.get(spec.version) ??
        verifyTag(run, mirror, spec.version, spec.sha);
      tags.set(spec.version, verify);
      await verify;
      pairs.push({ ...spec, nodeImage, status: 'pending' });
    } catch (error) {
      if (!(error instanceof PreflightError)) throw error;
      pairs.push({
        ...spec,
        nodeImage,
        status: 'unsupported',
        reason: error.message,
      });
    }
  }
  const canary = pairs.find(({ status }) => status === 'pending');
  if (canary) await checkOutputMount(run, scratch, canary.nodeImage);
  return { mirror, pairs };
}

async function pinNode(run: Command, reference: string) {
  const [name, pin] = reference.split('@');
  const pull = () =>
    required(
      run,
      'docker',
      ['pull', reference],
      `Cannot pull ${reference}.`,
      300_000,
    );
  const inspect = [
    'image',
    'inspect',
    '--format',
    '{{json .RepoDigests}}',
    reference,
  ];
  if (!pin) await pull();
  let local = await run('docker', inspect, 15_000);
  if (pin && (local.exitCode !== 0 || local.failure)) {
    await pull();
    local = await run('docker', inspect, 15_000);
  }
  const entries = parseJson(local.stdout);
  const digests = new Set<string>();
  if (local.exitCode === 0 && !local.failure && Array.isArray(entries)) {
    for (const entry of entries) {
      if (typeof entry !== 'string') continue;
      const match =
        /^(?:node|docker\.io\/library\/node)@(sha256:[0-9a-f]{64})$/u.exec(
          entry,
        );
      if (match?.[1]) digests.add(match[1]);
    }
  }
  const digest = pin ?? (digests.size === 1 ? [...digests][0] : undefined);
  if (!digest || !digests.has(digest))
    throw new PreflightError(
      `Could not verify local registry digest for ${reference}.`,
    );
  return `${name}@${digest}`;
}

async function verifyTag(
  run: Command,
  mirror: string,
  tag: string,
  sha: string,
) {
  const ref = `refs/tags/${tag}`;
  const verify = [
    '--git-dir',
    mirror,
    'rev-parse',
    '--verify',
    `${ref}^{commit}`,
  ];
  let result = await run('git', verify, 15_000);
  if (result.exitCode !== 0 || result.failure) {
    await required(
      run,
      'git',
      [
        '--git-dir',
        mirror,
        'fetch',
        '--no-tags',
        '--depth=1',
        replayTarget.repo,
        `${ref}:${ref}`,
      ],
      `Cannot fetch missing date-fns tag ${tag}.`,
      120_000,
    );
    result = await run('git', verify, 15_000);
  }
  if (result.exitCode !== 0 || result.failure)
    throw new PreflightError(`Cannot read cached date-fns tag ${tag}.`);
  try {
    verifySha(tag, result.stdout.trim(), sha);
  } catch {
    throw new PreflightError(
      `date-fns cache contains an unexpected commit for ${tag}.`,
    );
  }
}

const canaryText = 'greenwitness-output-ok';
async function checkOutputMount(run: Command, scratch: string, image: string) {
  const output = mkdtempSync(join(scratch, 'canary-'));
  const name = `gw-night-${output.slice(-6)}-canary`;
  try {
    requireOutputDirectory(output);
    const result = await run(
      'docker',
      [
        ...mountedArgs(name, output),
        image,
        'node',
        '-e',
        `require('node:fs').writeFileSync('/out/report.json', '${canaryText}')`,
      ],
      15_000,
    );
    if (
      result.exitCode !== 0 ||
      result.failure ||
      readRaw(output) !== canaryText
    )
      throw new Error('Canary output unavailable.');
  } catch (error) {
    if (error instanceof PreflightError) throw error;
    throw new PreflightError(
      'Docker output mount canary failed: uid 1000:1000 could not write a file visible on the host. Check that night scratch is shared with Docker and /out is writable.',
    );
  } finally {
    await cleanupRunOutput(run, name, output);
  }
}

export async function discoverZones(
  run: Command,
  id: string,
  image = baseImage,
) {
  const text = await required(
    run,
    'docker',
    [
      'run',
      '--rm',
      '--name',
      `gw-night-${id}-zones`,
      '--log-driver',
      'none',
      '--network',
      'none',
      '--user',
      '1000:1000',
      '--pull',
      'never',
      image,
      'node',
      '-e',
      `console.log(JSON.stringify(Intl.supportedValuesOf('timeZone')))`,
    ],
    'Could not enumerate time zones inside the pinned Node image.',
  );
  const zones = z.array(zoneSchema).min(1).max(1000).safeParse(parseJson(text));
  if (!zones.success || new Set(zones.data).size !== zones.data.length)
    throw new PreflightError(
      'Pinned Node returned an invalid time-zone inventory.',
    );
  return zones.data.sort();
}

export async function predictionEvidence(run: Command, mirror: string) {
  const files = [];
  for (const file of replayTarget.evidenceFiles) {
    const { sha } = replayTarget.versions.buggy;
    const text = await required(
      run,
      'git',
      ['--git-dir', mirror, 'show', `${sha}:${file}`],
      'Cached prediction evidence could not be read.',
    );
    files.push({
      file,
      content: redactReplayText(text, [mirror]).slice(0, 4500),
    });
  }
  return files;
}

const installCommands: [string, string][] = [
  ['package-lock.json', 'npm ci --ignore-scripts --no-audit --no-fund'],
  [
    'pnpm-lock.yaml',
    'corepack pnpm install --frozen-lockfile --ignore-scripts',
  ],
  ['yarn.lock', 'corepack yarn install --frozen-lockfile --ignore-scripts'],
];

async function buildImage(
  run: Command,
  pair: Pair,
  mirror: string,
  scratch: string,
  name: string,
  files: string[],
) {
  const install = installCommands.find(([lock]) => files.includes(lock));
  if (!install)
    throw new PreflightError(
      'No supported dependency lockfile at the pinned commit.',
    );
  const pin = `${pair.nodeImage}:${pair.sha}:c6`;
  const inspect = [
    'image',
    'inspect',
    '--format',
    '{{.Id}} {{index .Config.Labels "greenwitness.night.input"}}',
    name,
  ];
  const verifiedId = (text: string) => {
    const [image, input] = text.trim().split(' ');
    return input === pin ? digestSchema.safeParse(image).data : undefined;
  };
  const cached = await run('docker', inspect, 15_000);
  if (cached.exitCode === 0 && !cached.failure) {
    const image = verifiedId(cached.stdout);
    if (image) return image;
  }
  const dir = mkdtempSync(join(scratch, 'build-'));
  try {
    writeFileSync(
      join(dir, 'Dockerfile'),
      `ARG BASE_IMAGE\nFROM \${BASE_IMAGE}\nADD --chown=node:node source.tar /home/node/replay/\nWORKDIR /home/node/replay\nRUN chown node:node /home/node/replay\nUSER node\nRUN ${install[1]} && test -x node_modules/.bin/vitest\n`,
      { mode: 0o600 },
    );
    await required(
      run,
      'git',
      [
        '--git-dir',
        mirror,
        'archive',
        '--format=tar',
        '--output',
        join(dir, 'source.tar'),
        pair.sha,
      ],
      `Cannot archive cached ${pair.version}.`,
      120_000,
    );
    await required(
      run,
      'docker',
      [
        'build',
        '--pull=false',
        '--build-arg',
        `BASE_IMAGE=${pair.nodeImage}`,
        '--label',
        `greenwitness.night.input=${pin}`,
        '--tag',
        name,
        dir,
      ],
      `Cannot build locked dependencies for ${pair.version} on ${pair.nodeImage}.`,
      900_000,
    );
    const image = verifiedId(
      await required(
        run,
        'docker',
        inspect,
        'Cannot inspect the built job image.',
      ),
    );
    if (!image)
      throw new PreflightError(
        'Could not verify built image ID and input label.',
      );
    return image;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function preparePair(
  run: Command,
  pair: Pair,
  mirror: string,
  scratch: string,
  id: string,
  index: number,
  config: NightConfig,
): Promise<PreparedImage> {
  const files = (
    await required(
      run,
      'git',
      ['--git-dir', mirror, 'ls-tree', '--name-only', pair.sha],
      'Cannot read pinned source inventory.',
    )
  ).split('\n');
  const image = await buildImage(
    run,
    pair,
    mirror,
    scratch,
    `greenwitness-night:${id}-${index}-${pair.version}`,
    files,
  );
  const probeName = `gw-night-${id}-vitest-${index}`;
  await run('docker', ['container', 'rm', '-f', probeName], 15_000);
  const text = await required(
    run,
    'docker',
    [
      ...isolatedTestArgs(probeName),
      image,
      'node',
      '-p',
      "require('vitest/package.json').version",
    ],
    'Cannot detect the installed Vitest version.',
  );
  const major = Number.parseInt(text.split('.')[0] ?? '', 10);
  if (!Number.isSafeInteger(major) || major < 0)
    throw new PreflightError('Invalid installed Vitest version.');
  let reason = '';
  for (const command of reporterCommands(files, major)) {
    const prepared = { id: image, command };
    reason = await testCanary(run, pair, id, scratch, index, config, prepared);
    if (!reason) return prepared;
  }
  throw new PreflightError(`Vitest JSON canary failed: ${reason}`);
}

async function testCanary(
  run: Command,
  pair: Pair,
  id: string,
  scratch: string,
  index: number,
  config: NightConfig,
  image: PreparedImage,
) {
  for (const kind of ['targeted', 'suite'] as const) {
    const job: NightJob = {
      id: -(index + 1),
      attempts: 1,
      stage: kind === 'targeted' ? 'A' : 'B',
      version: pair.version,
      tag: pair.version,
      target: replayTarget.id,
      kind,
      environment: { tz: 'Etc/UTC', nodeImage: pair.nodeImage },
      repeat: 0,
      status: 'running',
      result_path: null,
      outcome: null,
    };
    const name = containerName(id, job);
    await removeContainer(run, name);
    const output = mkdtempSync(join(scratch, 'vitest-canary-'));
    const result = await runTestWithOutput(
      run,
      name,
      job,
      image,
      config,
      scratch,
      output,
    );
    if (
      !result.files.some(
        (file) => file.status === 'pass' || file.assertions.length,
      )
    ) {
      const detail = [
        ...result.diagnostics,
        ...(result.container?.tail.slice(-2) ?? []),
      ]
        .join(' ')
        .slice(0, 500);
      return `${kind}: ${detail || 'no usable test results'}`;
    }
  }
  return '';
}

export function containerName(id: string, job: NightJob) {
  return `gw-night-${id}-${job.id}-${job.attempts}`;
}
export function rawDirectory(scratch: string, job: NightJob) {
  return join(scratch, `output-${job.id}-${job.attempts}`);
}
export async function cleanupContainer(
  run: Command,
  id: string,
  job: NightJob,
  scratch: string,
) {
  await removeContainer(run, containerName(id, job));
  const output = rawDirectory(scratch, job);
  setOutputMode(output, 0o700);
  rmSync(output, { recursive: true, force: true });
}

function removeContainer(run: Command, name: string) {
  return run('docker', ['container', 'rm', '-f', name], 15_000);
}

function setOutputMode(output: string, mode: number) {
  try {
    chmodSync(output, mode);
    return true;
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
      throw error;
    return false;
  }
}

function requireOutputDirectory(output: string) {
  if (
    !setOutputMode(output, 0o777) ||
    !statSync(output, { throwIfNoEntry: false })?.isDirectory()
  )
    throw new PreflightError('Docker output directory missing before run.');
}

async function cleanupRunOutput(run: Command, name: string, output: string) {
  try {
    setOutputMode(output, 0o700);
    await removeContainer(run, name);
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
}

function mountedArgs(name: string, output: string, tz?: string) {
  return [
    ...isolatedTestArgs(name, tz),
    '--log-driver',
    'none',
    '--ulimit',
    `fsize=${reportBytes}:${reportBytes}`,
    '--mount',
    `type=bind,source=${output},target=/out`,
  ];
}

export async function executeJob(
  run: Command,
  id: string,
  job: NightJob,
  image: PreparedImage | undefined,
  config: NightConfig,
  scratch: string,
): Promise<Outcome> {
  if (!image) return inconclusive('Prepared image unavailable.');
  const output = rawDirectory(scratch, job);
  mkdirSync(output, { mode: 0o700 });
  return runTestWithOutput(
    run,
    containerName(id, job),
    job,
    image,
    config,
    scratch,
    output,
  );
}

async function runTestWithOutput(
  run: Command,
  name: string,
  job: NightJob,
  image: PreparedImage,
  config: NightConfig,
  scratch: string,
  output: string,
): Promise<Outcome> {
  const policy = config[job.kind];
  const target = job.kind === 'targeted' ? replayTarget.testFile : undefined;
  const args = mountedArgs(name, output, job.environment.tz);
  args[args.indexOf('--memory') + 1] = `${policy.memoryMb}m`;
  args[args.indexOf('--memory-swap') + 1] = `${policy.memoryMb}m`;
  try {
    requireOutputDirectory(output);
    const result = await run(
      'docker',
      [
        ...args,
        '-e',
        'CI=true',
        '-e',
        'VITEST_MAX_THREADS=2',
        '-e',
        'VITEST_MIN_THREADS=1',
        ...(job.environment.lang ? ['-e', `LANG=${job.environment.lang}`] : []),
        image.id,
        ...image.command,
        ...(target ? [target] : []),
      ],
      policy.timeoutMs,
    );
    const paths = [scratch, homedir()];
    const outcome =
      result.failure || result.exitCode === null
        ? inconclusive(
            result.failure ?? 'Docker did not return an exit status.',
          )
        : parseReport(readRaw(output), result.exitCode, paths, target);
    if (outcome.status === 'inconclusive') {
      const tail = sanitizeOutput(
        stripVTControlCharacters(result.outputTail ?? result.stdout),
        paths,
      );
      outcome.container = { exitCode: result.exitCode, tail };
    }
    return outcome;
  } finally {
    await cleanupRunOutput(run, name, output);
  }
}

function readRaw(output: string) {
  let fd: number | undefined;
  try {
    fd = openSync(
      join(output, 'report.json'),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = fstatSync(fd);
    if (stat.isFile() && stat.size <= reportBytes)
      return readFileSync(fd, 'utf8');
  } catch {
    /* Missing/inaccessible report is inconclusive. */
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
