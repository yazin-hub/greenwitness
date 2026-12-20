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
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { z } from 'zod';
import { killOwnedGroup, observeChild } from '../runner/baseline-process.js';
import { stateRoot } from '../runner/baseline-state.js';
import {
  imageDigest,
  installRecipe,
  isolatedTestArgs,
} from '../runner/replay-engine.js';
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
import { baseImage, type NightConfig } from './config.js';
import {
  inconclusive,
  parseJson,
  parseReport,
  reportBytes,
  versions,
  zoneSchema,
  type Outcome,
  type Version,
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
export type Images = Map<string, Record<Version, string>>;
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
        tool === 'docker' && args.includes('--outputFile=/out/report.json'),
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
  if (result.exitCode !== 0 || result.failure)
    throw new PreflightError(message);
  return result.stdout.trim();
}

export async function preflight(
  run: Command,
  config: NightConfig,
  directory: string,
  mirrorPath: string,
  scratch: string,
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
  const images = [baseImage, ...config.extraNodeImages];
  for (const image of images) {
    const pin = image.slice('node@'.length);
    const digests = await required(
      run,
      'docker',
      ['image', 'inspect', '--format', '{{json .RepoDigests}}', image],
      `Pinned image is not local: ${image}. Pull it first.`,
    );
    try {
      imageDigest(digests, {
        ...replayTarget,
        image,
        expectedImageDigest: pin,
      });
    } catch {
      throw new PreflightError(
        `Could not verify local registry digest for ${image}.`,
      );
    }
  }
  for (const { tag, sha } of Object.values(replayTarget.versions)) {
    const ref = await required(
      run,
      'git',
      ['--git-dir', mirror, 'rev-parse', `refs/tags/${tag}^{commit}`],
      `date-fns cache is missing ${tag}; populate it with the historical replay first.`,
    );
    try {
      verifySha(tag, ref, sha);
    } catch {
      throw new PreflightError(
        `date-fns cache contains an unexpected commit for ${tag}.`,
      );
    }
  }
  await checkOutputMount(run, scratch);
  return { mirror, images };
}

const canaryText = 'greenwitness-output-ok';
async function checkOutputMount(run: Command, scratch: string) {
  const output = mkdtempSync(join(scratch, 'canary-'));
  const name = `gw-night-${output.slice(-6)}-canary`;
  try {
    chmodSync(output, 0o777);
    const result = await run(
      'docker',
      [
        ...mountedArgs(name, output),
        baseImage,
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
  } catch {
    throw new PreflightError(
      'Docker output mount canary failed: uid 1000:1000 could not write a file visible on the host. Check that night scratch is shared with Docker and /out is writable.',
    );
  } finally {
    chmodSync(output, 0o700);
    try {
      await run('docker', ['container', 'rm', '-f', name], 15_000);
    } finally {
      rmSync(output, { recursive: true, force: true });
    }
  }
}

export async function discoverZones(run: Command, id: string) {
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
      baseImage,
      'node',
      '-e',
      `console.log(JSON.stringify(Intl.supportedValuesOf('timeZone')))`,
    ],
    'Could not enumerate time zones inside the historical Node image.',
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

export async function prepareImages(
  run: Command,
  bases: string[],
  mirror: string,
  scratch: string,
  id: string,
  config: NightConfig,
): Promise<Images> {
  const images: Images = new Map();
  for (const [index, base] of bases.entries()) {
    const versionsForBase: Record<Version, string> = { buggy: '', fixed: '' };
    for (const version of versions) {
      const { tag, sha } = replayTarget.versions[version];
      const name = `greenwitness-night:${id}-${index}-${version}`;
      const inspect = [
        'image',
        'inspect',
        '--format',
        '{{.Id}} {{index .Config.Labels "greenwitness.night.input"}}',
        name,
      ];
      const pin = `${base}:${sha}`;
      const verifiedId = (text: string) => {
        const [image, input] = text.trim().split(' ');
        return input === pin ? digestSchema.safeParse(image).data : undefined;
      };
      const cached = await run('docker', inspect, 15_000);
      let image =
        cached.exitCode === 0 && !cached.failure
          ? verifiedId(cached.stdout)
          : undefined;
      if (!image) {
        const dir = mkdtempSync(join(scratch, 'build-'));
        try {
          writeFileSync(join(dir, 'Dockerfile'), installRecipe, {
            mode: 0o600,
          });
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
              sha,
            ],
            `Cannot archive cached ${tag}.`,
            120_000,
          );
          await required(
            run,
            'docker',
            [
              'build',
              '--pull=false',
              '--build-arg',
              `BASE_IMAGE=${base}`,
              '--label',
              `greenwitness.night.input=${pin}`,
              '--tag',
              name,
              dir,
            ],
            `Cannot build locked dependencies for ${tag} on ${base}. Check registry connectivity, image compatibility and disk space.`,
            900_000,
          );
          image = verifiedId(
            await required(
              run,
              'docker',
              inspect,
              'Cannot inspect the built job image.',
            ),
          );
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
      if (!image)
        throw new PreflightError(
          `Could not verify built image for ${tag} on ${base}.`,
        );
      versionsForBase[version] = image;
      ensureDisk(scratch, config.minFreeGb);
    }
    images.set(base, versionsForBase);
  }
  return images;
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
  await run(
    'docker',
    ['container', 'rm', '-f', containerName(id, job)],
    15_000,
  );
  const output = rawDirectory(scratch, job);
  try {
    chmodSync(output, 0o700);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
      throw error;
  }
  rmSync(output, { recursive: true, force: true });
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
  images: Images,
  config: NightConfig,
  scratch: string,
): Promise<Outcome> {
  const image = images.get(job.environment.nodeImage)?.[job.version];
  if (!image) return inconclusive('Prepared image unavailable.');
  const output = rawDirectory(scratch, job);
  const policy = config[job.kind];
  const target = job.kind === 'targeted' ? replayTarget.testFile : undefined;
  const args = mountedArgs(containerName(id, job), output, job.environment.tz);
  args[args.indexOf('--memory') + 1] = `${policy.memoryMb}m`;
  args[args.indexOf('--memory-swap') + 1] = `${policy.memoryMb}m`;
  mkdirSync(output, { mode: 0o700 });
  try {
    chmodSync(output, 0o777); // Set explicitly: mkdir's mode is subject to umask.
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
        image,
        'npx',
        '--no-install',
        'vitest',
        'run',
        '--reporter=json',
        '--outputFile=/out/report.json',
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
    chmodSync(output, 0o700);
    await cleanupContainer(run, id, job, scratch);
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
