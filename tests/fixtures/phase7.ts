import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { SandboxRunCommand } from '@future-agi/omega-core';
import type { Execute } from '../../src/runner/replay-engine.js';
import { tzScript } from '../../src/agents/engineer-patch.js';
import { mockReplay, mockResult, tirionResult } from './tirion-replay.js';

const testFile = 'test/dst/getISOWeek/basic.ts';
const testCommand = `env TZ=UTC npx tsx ./${testFile}`;
const patch = `diff --git a/${tzScript} b/${tzScript}\n--- a/${tzScript}\n+++ b/${tzScript}\n@@ -1 +1,2 @@\n old\n+${testCommand}\ndiff --git a/${testFile} b/${testFile}\nnew file mode 100644\n--- /dev/null\n+++ b/${testFile}\n@@ -0,0 +1 @@\n+assert.strictEqual(getISOWeek(d), 1);\n`;

export function mockPhase7(
  rejections = 0,
  beforeVerifier?: () => void,
  initialReplay = true,
): Execute {
  const replay = mockReplay();
  const ok = (output = '') => ({ exitCode: 0, output });
  let archivedFiles: readonly string[] = [];
  let verifierBuilds = 0;
  let verifying = !initialReplay;
  return (tool, args, timeout) => {
    if (tool === 'git' && args[2] === 'archive') archivedFiles = args.slice(7);
    if (tool === 'tar') {
      const source = args.at(-1)!;
      for (const file of archivedFiles.length
        ? archivedFiles
        : [tzScript, testFile]) {
        const path = join(source, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, 'old\n');
      }
      return ok();
    }
    if (tool === 'git' && args.includes('init') && args[0] === '-C')
      mkdirSync(join(args[1]!, '.git'));
    if (tool === 'git' && args.includes('diff')) return ok(patch);
    if (tool === 'git' && args.includes('--check')) {
      beforeVerifier?.();
      expectPatch(args.at(-1)!);
      verifying = true;
    }
    if (
      tool === 'git' &&
      verifying &&
      args.includes('apply') &&
      !args.includes('--check')
    )
      writeFileSync(join(args[1]!, tzScript), `old\n${testCommand}\n`);
    if (tool === 'docker' && verifying && args[0] === 'build') {
      verifierBuilds++;
      return ok();
    }
    if (tool === 'docker' && verifying && args[0] === 'run') {
      if (verifierBuilds % 4 === 2) {
        const iteration = Math.ceil(verifierBuilds / 4);
        return iteration > rejections
          ? {
              exitCode: 1,
              output: `+ ${testCommand}\nAssertionError: failed\n    at assert (/replay/${testFile}:1:1)\n  actual: 16,\n  expected: 17,`,
            }
          : {
              exitCode: 1,
              output: 'AssertionError: unrelated failure TOKEN=synthetic',
            };
      }
      return ok();
    }
    return replay(tool, args, timeout);
  };
}

function expectPatch(path: string) {
  if (readFileSync(path, 'utf8') !== patch)
    throw new Error('Expected the Git patch.');
}

export function mockAgent(command: SandboxRunCommand, inputTokens = 410) {
  if (command.cwd === 'repo') {
    const stage = dirname(command.args![5]!);
    writeFileSync(join(stage, 'repo', tzScript), `old\n${testCommand}\n`);
  }
  return mockResult(command, {
    ...tirionResult,
    usage: { session: { input_tokens: inputTokens } },
  });
}
