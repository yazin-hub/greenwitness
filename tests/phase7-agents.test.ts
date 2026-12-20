import { LocalSandbox } from '@future-agi/omega-core';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { engineer } from '../src/agents/engineer.js';
import {
  tzScript,
  validatePatch,
  type CandidatePatch,
} from '../src/agents/engineer-patch.js';
import { verifier } from '../src/agents/verifier.js';
import type { Execute } from '../src/runner/replay-engine.js';
import { replayTarget } from '../src/runner/replay-target.js';
import {
  decision,
  mockResult,
  tirionResult,
} from './fixtures/tirion-replay.js';

const dst = 'test/dst/getISOWeek/basic.ts';
const command = `env TZ=UTC npx tsx ./${dst}`;
const scriptPatch = `diff --git a/${tzScript} b/${tzScript}\nindex abc..def 100755\n--- a/${tzScript}\n+++ b/${tzScript}\n@@ -1 +1,2 @@\n-old\n\\ No newline at end of file\n+old\n+${command}\n`;
const testEvidence = { commands: [command], files: [dst] };
const engineerFiles = [
  'scripts/test/tz.sh',
  'test/dst/eachDayOfInterval/basic.ts',
  'test/dst/parseISO/basic.ts',
  'src/getISOWeek/index.ts',
  'src/getISOWeek/test.ts',
];
const addedFile = (path: string, size = 2) =>
  `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${size} @@\n${'+assert(...);\n'.repeat(size)}`;
const patch: CandidatePatch = {
  patch: scriptPatch + addedFile(dst),
  files: [
    { path: tzScript, added: 2, removed: 1 },
    { path: dst, added: 2, removed: 0 },
  ],
};
const validate = (
  diff: string,
  after = `old\n${command}\n`,
  redact = (text: string) => text,
) => validatePatch(diff, 'old', after, redact);

it('accepts new DST files and a true append after a missing final newline', () => {
  expect(validate(patch.patch)).toEqual({
    status: 'ready',
    ...patch,
    testEvidence,
  });
});
it.each([
  ['', '', 'empty_patch'],
  [addedFile('src/getISOWeek/index.ts'), undefined, 'path_not_allowed'],
  [scriptPatch, 'replacement\nnew\n', 'script_not_append_only'],
  [
    scriptPatch.replace('-old', '-old\n-older'),
    undefined,
    'script_not_append_only',
  ],
  [addedFile(dst, 151), undefined, 'patch_too_large'],
  [
    addedFile(dst).replace('new file mode 100644\n', ''),
    undefined,
    'dst_file_not_new_text',
  ],
  [
    addedFile(dst).replace('100644', '120000'),
    undefined,
    'dst_file_not_new_text',
  ],
  [
    addedFile(dst).replace('@@ -0,0 +1,2 @@', 'GIT binary patch'),
    undefined,
    'dst_file_not_new_text',
  ],
  [addedFile(dst, 0), undefined, 'empty_patch'],
])('rejects invalid patch %#', (diff, after, reason) => {
  expect(validate(diff, after)).toEqual({ status: 'inconclusive', reason });
});
it.each([
  `env TZ=UTC npx tsx ./${dst} | cat`,
  `env TZ=UTC npx tsx ./${dst}; true`,
  `env TZ=UTC npx tsx ./${dst} && true`,
  'echo "$(date)"',
  'echo "`date`"',
  'echo "$HOME"',
  'echo "text" > file',
  'echo "unfinished',
  'echo "text\\\\"',
  'true',
  `env TZ=Not/AZone npx tsx ./${dst}`,
  `env TZ=+01:00 npx tsx ./${dst}`,
  'env TZ=UTC npx tsx ./test/dst/old.ts',
  'env TZ=UTC npx tsx ./test/dst/fixture.json',
])('rejects an unsupported tz.sh append: %s', (line) => {
  expect(
    validate(
      scriptPatch.replace(`+${command}`, `+${line}`) +
        addedFile(dst) +
        addedFile('test/dst/fixture.json'),
      `old\n${line}\n`,
    ),
  ).toEqual({ status: 'inconclusive', reason: 'script_command_not_allowed' });
});

it('allows only harmless text and commands for newly added tests', () => {
  const append = `\n# comment\necho "Checking date-fns ✅"\nenv TZ=America/St_Johns npx tsx ./${dst}`;
  expect(
    validate(
      scriptPatch.replace(
        `+${command}`,
        append
          .split('\n')
          .map((line) => `+${line}`)
          .join('\n'),
      ) + addedFile(dst),
      `old\n${append}\n`,
    ),
  ).toMatchObject({ status: 'ready' });
});

it('does not attribute a trace shared by the upstream script and the append to the patch', () => {
  const duplicate = scriptPatch.replaceAll('old', command) + addedFile(dst);
  expect(
    validatePatch(
      duplicate,
      command,
      `${command}\n${command}\n`,
      (text) => text,
    ),
  ).toMatchObject({
    status: 'ready',
    testEvidence: { commands: [], files: [dst] },
  });
});

it('rejects rather than writing a patch altered by redaction', () => {
  expect(validate(patch.patch, undefined, () => '[redacted]')).toMatchObject({
    reason: 'unsafe_patch_content',
  });
});

let workspace: string;
beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'phase7-agents-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(workspace, { recursive: true, force: true });
});

function commands(
  mode?:
    | 'fixed_conflict'
    | 'interrupt'
    | 'no_assertion'
    | 'apply_error'
    | 'build_error'
    | 'digest_mismatch',
) {
  let dockerBuilds = 0;
  let archivedFiles: readonly string[] = [];
  const digest = `sha256:${'1'.repeat(64)}`;
  return vi.fn<Execute>((tool, args) => {
    const ok = (output = '') => ({ exitCode: 0, output });
    if (tool === 'git' && args[2] === 'archive') archivedFiles = args.slice(7);
    if (tool === 'tar') {
      const dir = args.at(-1)!;
      for (const file of archivedFiles.length
        ? archivedFiles
        : [...engineerFiles, dst, 'package.json']) {
        mkdirSync(dirname(join(dir, file)), { recursive: true });
        writeFileSync(join(dir, file), 'old');
      }
    }
    if (tool === 'git' && args.includes('rev-parse'))
      return ok(
        args.at(-1)?.includes('v3.3.0')
          ? replayTarget.versions.buggy.sha
          : replayTarget.versions.fixed.sha,
      );
    if (tool === 'git' && args.includes('init'))
      mkdirSync(join(args[1]!, '.git'));
    if (tool === 'git' && args.includes('diff')) return ok(patch.patch);
    if (tool === 'git' && args.includes('--check') && mode === 'apply_error')
      return { exitCode: null, output: '', interrupted: true };
    if (
      tool === 'git' &&
      args.includes('--check') &&
      mode === 'fixed_conflict' &&
      args[1]?.endsWith('fixed-source')
    )
      return { exitCode: 1, output: '' };
    if (tool === 'git' && args.includes('apply') && !args.includes('--check'))
      writeFileSync(join(args[1]!, tzScript), `old\n${command}\n`);
    if (tool === 'docker' && args[0] === 'image' && args[1] === 'inspect')
      return ok(
        args[3] === '{{.Id}}'
          ? digest
          : JSON.stringify([
              `node@${mode === 'digest_mismatch' ? digest : replayTarget.expectedImageDigest}`,
            ]),
      );
    if (tool === 'docker' && args[0] === 'build') {
      dockerBuilds++;
      if (mode === 'build_error') return { exitCode: 1, output: '' };
    }
    if (tool === 'docker' && args[0] === 'run' && dockerBuilds === 2) {
      return {
        exitCode: 1,
        output:
          mode === 'no_assertion'
            ? 'Node missing'
            : `+ ${command}\nAssertionError: failed TOKEN=private-value\n    at assert (/replay/${dst}:2:1)\n  actual: 16,\n  expected: 17,`,
        interrupted: mode === 'interrupt',
      };
    }
    return ok();
  });
}

function options(execute = commands()) {
  return {
    execute,
    workspace,
    mirror: '/mirror',
    target: replayTarget,
    record: vi.fn(),
    pathsToRedact: [workspace],
    attempt: 1,
  };
}

it('supervises the Engineer and uses only the Git patch, not the result text', async () => {
  let engineerWorkspaceFiles: string[] = [];
  const run = vi
    .spyOn(LocalSandbox.prototype, 'run')
    .mockImplementation(async (command) => {
      const args = command.args!;
      const repo = join(dirname(args[5]!), 'repo');
      engineerWorkspaceFiles = readdirSync(repo, {
        recursive: true,
        encoding: 'utf8',
      })
        .filter(
          (path) =>
            path === '.git' ||
            (!path.startsWith('.git/') && statSync(join(repo, path)).isFile()),
        )
        .sort();
      expect(readFileSync(join(repo, tzScript), 'utf8')).toBe('old');
      writeFileSync(join(repo, tzScript), `old\n${testEvidence.commands[0]}\n`);
      return mockResult(command, {
        ...tirionResult,
        final_text: 'TOKEN=private-value',
      });
    });
  const config = options();
  expect(
    await engineer(
      {
        decision,
        exposedZones: ['Europe/Berlin'],
        assertionLines: ['AssertionError'],
      },
      config,
    ),
  ).toEqual({ status: 'ready', ...patch, testEvidence });
  const args = run.mock.calls[0]?.[0].args ?? [];
  expect(args[1]).toContain('intentionally partial');
  expect(args[1]).toContain('Do not search for other files');
  expect(engineerWorkspaceFiles).toEqual(['.git', ...engineerFiles].sort());
  expect(
    config.execute.mock.calls
      .find(([, command]) => command[2] === 'archive')?.[1]
      .slice(6),
  ).toEqual([replayTarget.versions.buggy.sha, ...engineerFiles]);
  expect(args).toContain('300');
  expect(args).toContain('auto-approve-ask');
  expect(args).not.toContain('--allow-network');
  expect(config.record).toHaveBeenCalledWith(
    expect.objectContaining({
      inputTokens: 410,
      rawFinalText: 'TOKEN=[redacted]',
      failure: null,
    }),
  );
  expect(config.execute.mock.calls.map(([, args]) => args)).toEqual(
    expect.arrayContaining([
      expect.arrayContaining(['add', '-f', '-N']),
      expect.arrayContaining(['init']),
      expect.arrayContaining(['commit']),
    ]),
  );
});

it.each([{ exit_code: 1 }, { outcome: { status: 'failed' } }])(
  'rejects an incomplete Engineer envelope: %j',
  async (override) => {
    vi.spyOn(LocalSandbox.prototype, 'run').mockImplementation(
      async (command) => mockResult(command, { ...tirionResult, ...override }),
    );
    const config = options();
    expect(
      await engineer(
        { decision, exposedZones: [], assertionLines: [] },
        config,
      ),
    ).toMatchObject({ reason: 'engineer_did_not_complete' });
    expect(
      config.execute.mock.calls.some(([, args]) => args.includes('diff')),
    ).toBe(false);
    expect(config.record).toHaveBeenCalledOnce();
  },
);

it('checks patch application on both tags before running three isolated trials per condition', () => {
  const config = options();
  const result = verifier(patch, config);
  expect(result.verdict.status).toBe('accepted');
  expect(result.imageDigest).toBe(replayTarget.expectedImageDigest);
  const builds = config.execute.mock.calls.filter(([, args]) =>
    args.includes('BASE_IMAGE=node@' + replayTarget.expectedImageDigest),
  );
  expect(builds).toHaveLength(2);
  expect(
    config.record.mock.calls.map(([name, runs]) => [name, runs.length]),
  ).toEqual([
    ['A', 3],
    ['B', 3],
    ['C', 3],
  ]);
  const calls = config.execute.mock.calls;
  const runs = calls.filter(
    ([tool, args]) => tool === 'docker' && args[0] === 'run',
  );
  expect(runs).toHaveLength(9);
  expect(calls.filter(([, args]) => args.includes('--check'))).toHaveLength(2);
  expect(calls.findIndex(([tool]) => tool === 'docker')).toBeGreaterThan(
    calls.findLastIndex(([, args]) => args.includes('--check')),
  );
  for (const [, args] of runs) {
    expect(args.slice(-3)).toEqual(['bash', '-x', tzScript]);
    expect(args).toEqual(
      expect.arrayContaining(['--network', 'none', '--user', '1000:1000']),
    );
    expect(args.some((arg) => arg.startsWith('TZ='))).toBe(false);
  }
  expect(result.runs.B[0]?.output).toContain('TOKEN=[redacted]');
});

it('checks the saved patch against the full exports before building', () => {
  const config = options();
  const modified = {
    patch: patch.patch + addedFile('src/getISOWeek/index.ts'),
  };
  expect(verifier(modified, config).verdict.reason).toBe(
    'patch_not_applicable',
  );
  expect(config.execute.mock.calls.some(([tool]) => tool === 'docker')).toBe(
    false,
  );
  const archives = config.execute.mock.calls.filter(
    ([tool, args]) => tool === 'git' && args[2] === 'archive',
  );
  expect(archives.map(([, args]) => args.slice(6))).toEqual([
    [replayTarget.versions.buggy.sha],
    [replayTarget.versions.fixed.sha],
  ]);
});

it('aborts the Verifier without building or running on a mismatched digest', () => {
  const config = options(commands('digest_mismatch'));
  expect(() => verifier(patch, config)).toThrow(
    `Digest mismatch for ${replayTarget.image}`,
  );
  expect(
    config.execute.mock.calls
      .filter(([tool]) => tool === 'docker')
      .map(([, args]) => args[0]),
  ).toEqual(['image']);
});

it.each([
  ['fixed_conflict', 'patch_not_applicable'],
  ['apply_error', 'infrastructure'],
  ['build_error', 'infrastructure'],
] as const)('marks %s inconclusive', (mode, reason) => {
  const config = options(commands(mode));
  expect(verifier(patch, config).verdict).toEqual({
    status: 'inconclusive',
    reason,
  });
  if (mode === 'fixed_conflict')
    expect(config.execute.mock.calls.some(([tool]) => tool === 'docker')).toBe(
      false,
    );
});

it('records times for an attempted trial even when the executor throws', () => {
  const execute = commands();
  const config = options(
    vi.fn<Execute>((tool, args, timeout) => {
      if (tool === 'docker' && args[0] === 'run')
        throw new Error('Executor unavailable');
      return execute(tool, args, timeout);
    }),
  );
  const result = verifier(patch, config);
  expect(result.runs.A).toEqual([
    {
      status: 'inconclusive',
      output: '',
      exitCode: null,
      startedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u),
      finishedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u),
    },
  ]);
  expect(result.runs.B).toEqual([]);
  expect(config.record).toHaveBeenCalledWith('A', result.runs.A);
});

it.each([
  ['interrupt', 'infrastructure_error'],
  ['no_assertion', 'failure_unrelated'],
] as const)('rejects B trials with %s', (mode, reason) => {
  const config = options(commands(mode));
  expect(verifier(patch, config).verdict).toEqual({
    status: 'rejected',
    reason,
  });
  if (mode === 'interrupt')
    expect(
      config.execute.mock.calls.filter(([, args]) => args[0] === 'container'),
    ).toHaveLength(3);
});
