import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

function trusted(path: string) {
  const stat = statSync(path);
  // Standard Homebrew permits macOS administrators to maintain the installation.
  const admin =
    process.platform === 'darwin' &&
    path.startsWith('/opt/homebrew/') &&
    stat.gid === 80;
  return (
    (stat.uid === 0 || stat.uid === process.getuid?.()) &&
    (stat.mode & 0o002) === 0 &&
    ((stat.mode & 0o020) === 0 || admin)
  );
}

function trustedParents(path: string) {
  for (let directory = dirname(path); ; directory = dirname(directory)) {
    if (!trusted(directory)) return false;
    if (directory === dirname(directory)) return true;
  }
}

function resolveTool(name: string, candidates: string[], mode: number) {
  for (const candidate of candidates) {
    try {
      const path = realpathSync(candidate);
      if (
        !statSync(path).isFile() ||
        !trusted(path) ||
        !trustedParents(candidate) ||
        !trustedParents(path)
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

export function npmEntrypoint() {
  return resolveTool(
    'npm',
    [
      join(
        dirname(dirname(process.execPath)),
        'lib/node_modules/npm/bin/npm-cli.js',
      ),
      ...(process.platform === 'darwin'
        ? ['/opt/homebrew/lib/node_modules/npm/bin/npm-cli.js']
        : []),
      '/usr/local/lib/node_modules/npm/bin/npm-cli.js',
      '/usr/lib/node_modules/npm/bin/npm-cli.js',
      '/usr/share/nodejs/npm/bin/npm-cli.js',
    ],
    constants.R_OK,
  );
}

export function restrictedEnvironment() {
  return {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    LANG: 'C',
    CI: 'true',
  };
}
