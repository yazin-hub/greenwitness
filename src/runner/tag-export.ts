import { mkdirSync } from 'node:fs';
import type { Execute, Tool } from './replay-engine.js';
import { verifySha, type ReplayTarget } from './replay-target.js';

export function checked(
  execute: Execute,
  tool: Tool,
  args: string[],
  timeout = 30_000,
) {
  const result = execute(tool, args, timeout);
  if (result.exitCode !== 0 || result.interrupted)
    throw new Error(`Could not complete ${tool} operation.`);
  return result.stdout ?? result.output;
}

export function archiveTag(
  execute: Execute,
  mirror: string,
  version: ReplayTarget['versions']['buggy'],
  archive: string,
  paths: readonly string[] = [],
) {
  const git = (...args: string[]) =>
    checked(execute, 'git', ['--git-dir', mirror, ...args], 120_000);
  verifySha(
    version.tag,
    git('rev-parse', `refs/tags/${version.tag}^{commit}`),
    version.sha,
  );
  git('archive', '--format=tar', '--output', archive, version.sha, ...paths);
}

export function extractTag(
  execute: Execute,
  archive: string,
  directory: string,
) {
  mkdirSync(directory, { mode: 0o700 });
  checked(execute, 'tar', ['-xf', archive, '-C', directory], 120_000);
}
