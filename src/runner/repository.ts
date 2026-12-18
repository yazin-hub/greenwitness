import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { gitExecutable, restrictedEnvironment } from './toolchain.js';

const packageSchema = z.object({
  name: z.literal('greenwitness'),
  packageManager: z.string().regex(/^npm@\d/),
  scripts: z.object({
    test: z.string(),
    'test:coverage': z.literal('vitest run --coverage'),
  }),
  devDependencies: z.object({ vitest: z.string() }),
});

export function inspectRepository(root: string) {
  const executable = gitExecutable();
  const git = (...args: string[]) => {
    const result = spawnSync(executable, args, {
      cwd: root,
      env: restrictedEnvironment(),
      encoding: 'utf8',
      timeout: 5_000,
    });
    if (result.error || result.status !== 0 || result.signal)
      throw new Error('Could not inspect the GreenWitness Git checkout.');
    return result.stdout;
  };
  if (git('rev-parse', '--show-toplevel').trim() !== realpathSync(root))
    throw new Error('Expected the GreenWitness repository root.');
  if (lstatSync(join(root, '.npmrc'), { throwIfNoEntry: false }))
    throw new Error('Investigation does not run with a project .npmrc.');
  const revision = git('rev-parse', 'HEAD').trim();
  const paths = [
    ...new Set(
      git(
        'ls-files',
        '-z',
        '--cached',
        '--others',
        '--exclude-standard',
        '--',
        'src/',
        'tests/',
        'package.json',
        'package-lock.json',
        'vitest.config.ts',
        'tsconfig.json',
        'tsconfig.build.json',
      )
        .split('\0')
        .filter(Boolean),
    ),
    // Match Array.sort's default UTF-16 ordering without locale-dependent collation.
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const fingerprint = createHash('sha256');
  fingerprint.update(
    JSON.stringify([process.version, process.platform, process.arch]),
  );
  for (const path of paths) {
    if (
      path
        .split('/')
        .some((part) => part === '.env' || part.startsWith('.env.'))
    )
      continue;
    const fullPath = join(root, path);
    const stat = lstatSync(fullPath, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || realpathSync(fullPath) !== fullPath))
      throw new Error(
        'Investigation inputs must be regular files inside the checkout.',
      );
    fingerprint.update(
      JSON.stringify([
        path,
        stat
          ? createHash('sha256').update(readFileSync(fullPath)).digest('hex')
          : null,
      ]),
    );
  }
  const pkg = packageSchema.parse(
    JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')),
  );
  const sources = paths.filter(
    (path) =>
      path.startsWith('src/') &&
      path.endsWith('.ts') &&
      !path.endsWith('.d.ts') &&
      lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile(),
  );
  const dirtyInputs =
    git(
      'status',
      '--porcelain',
      '--',
      'src/',
      'tests/',
      'package.json',
      'package-lock.json',
      'vitest.config.ts',
      'tsconfig.json',
      'tsconfig.build.json',
    ).length > 0;
  return {
    name: pkg.name,
    revision,
    fingerprint: fingerprint.digest('hex'),
    dirtyInputs,
    packageManager: pkg.packageManager,
    testFramework: `Vitest ${pkg.devDependencies.vitest}`,
    scripts: pkg.scripts,
    sources,
  };
}

export type Repository = ReturnType<typeof inspectRepository>;
