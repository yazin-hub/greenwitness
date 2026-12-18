import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function requireTrustedAncestors(directory: string) {
  for (let path = directory; ; path = dirname(path)) {
    const stat = lstatSync(path);
    const trustedOwner = stat.uid === 0 || stat.uid === process.getuid?.();
    // A system sticky directory (such as /tmp) protects its owned child entries.
    const systemSticky = stat.uid === 0 && (stat.mode & 0o1000) !== 0;
    if (
      !stat.isDirectory() ||
      !trustedOwner ||
      ((stat.mode & 0o022) !== 0 && !systemSticky)
    ) {
      throw new Error('Invalid investigation state directory.');
    }
    if (path === dirname(path)) return;
  }
}

export function stateRoot(directory: string, create = false): string {
  if (directory.split(sep).includes('..'))
    throw new Error('Invalid investigation state directory.');
  const path = resolve(directory);
  if (create) {
    // Check the nearest existing ancestor before mkdir can follow any link.
    let ancestor = path;
    while (!lstatSync(ancestor, { throwIfNoEntry: false }))
      ancestor = dirname(ancestor);
    requireTrustedAncestors(ancestor);
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (
    !stat?.isDirectory() ||
    realpathSync(path) !== path ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o022) !== 0
  ) {
    throw new Error('Invalid investigation state directory.');
  }
  requireTrustedAncestors(dirname(path));
  return path;
}

export function baselineAttempt(directory: string, attempt: string): string {
  if (!/^baseline-[A-Za-z0-9]{6}$/.test(attempt))
    throw new Error('Invalid baseline attempt directory.');
  return stateRoot(join(directory, attempt));
}

export function openStateLock(
  directory: string,
  name: 'baseline-lock.sqlite' | 'execution-lock.sqlite',
): DatabaseSync {
  const lockPath = join(stateRoot(directory), name);
  for (const path of [
    lockPath,
    `${lockPath}-journal`,
    `${lockPath}-wal`,
    `${lockPath}-shm`,
  ]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (
      stat &&
      (!stat.isFile() ||
        stat.uid !== process.getuid?.() ||
        stat.nlink !== 1 ||
        (stat.mode & 0o022) !== 0)
    ) {
      throw new Error('Invalid investigation lock file.');
    }
  }
  return new DatabaseSync(lockPath);
}
