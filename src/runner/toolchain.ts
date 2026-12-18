import {
  accessSync,
  constants,
  lstatSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';

function trusted(
  path: string,
  allowSystemSticky = false,
  allowHomebrew = false,
) {
  const stat = statSync(path);
  // In a system-owned sticky directory, other users cannot replace an owned child.
  if (
    allowSystemSticky &&
    stat.uid === 0 &&
    stat.isDirectory() &&
    (stat.mode & 0o1000) !== 0
  )
    return true;
  const homebrewAdmin =
    allowHomebrew &&
    process.platform === 'darwin' &&
    path.startsWith('/opt/homebrew/') &&
    stat.gid === 80;
  return (
    (stat.uid === 0 || stat.uid === process.getuid?.()) &&
    (stat.mode & (homebrewAdmin ? 0o002 : 0o022)) === 0
  );
}

function trustedParents(
  path: string,
  allowSystemSticky = false,
  allowHomebrew = false,
) {
  for (let directory = dirname(path); ; directory = dirname(directory)) {
    if (!trusted(directory, allowSystemSticky, allowHomebrew)) return false;
    if (directory === dirname(directory)) return true;
  }
}

function resolveTool(
  name: string,
  candidates: string[],
  mode: number,
  allowHomebrew = false,
) {
  for (const candidate of candidates) {
    try {
      const path = realpathSync(candidate);
      if (
        !statSync(path).isFile() ||
        !trusted(path, false, allowHomebrew) ||
        !trustedParents(candidate, false, allowHomebrew) ||
        !trustedParents(path, false, allowHomebrew)
      )
        continue;
      accessSync(path, mode);
      return path;
    } catch {
      // Try the next installation location, never the ambient PATH.
    }
  }
  throw new Error(`Could not locate a trusted ${name} installation.`);
}

export function gitExecutable() {
  return resolveTool('Git', ['/usr/bin/git', '/bin/git'], constants.X_OK);
}

export function dockerExecutable() {
  return resolveTool(
    'Docker',
    [
      '/usr/bin/docker',
      '/usr/local/bin/docker',
      '/opt/homebrew/bin/docker',
      '/Applications/Docker.app/Contents/Resources/bin/docker',
    ],
    constants.X_OK,
    true,
  );
}

export class VitestValidationError extends Error {
  constructor(readonly reason: 'missing' | 'untrusted') {
    super(
      reason === 'missing'
        ? 'Local Vitest entry point is missing; baseline subprocess was not started.'
        : 'Local Vitest entry point failed trust validation; baseline subprocess was not started.',
    );
  }
}

export function vitestEntrypoint(root: string) {
  const entry = resolve(root, 'node_modules', 'vitest', 'vitest.mjs');
  try {
    const stat = lstatSync(entry, { throwIfNoEntry: false });
    if (!stat) throw new VitestValidationError('missing');
    if (
      !stat.isFile() ||
      realpathSync(entry) !== entry ||
      !trusted(entry) ||
      !trustedParents(entry, true)
    ) {
      throw new VitestValidationError('untrusted');
    }
    accessSync(entry, constants.R_OK);
    return entry;
  } catch (error) {
    if (error instanceof VitestValidationError) throw error;
    throw new VitestValidationError('untrusted');
  }
}

export function restrictedEnvironment() {
  return {
    PATH: '/usr/bin:/bin',
    LANG: 'C',
    CI: 'true',
  };
}
