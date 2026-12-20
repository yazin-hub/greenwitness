import { writeFileSync } from 'node:fs';
import type {
  SandboxCommandResult,
  SandboxRunCommand,
} from '@future-agi/omega-core';
import { evidenceFiles } from '../../src/agents/investigator.js';
import type { Execute } from '../../src/runner/replay-engine.js';
import { replayTarget } from '../../src/runner/replay-target.js';

export const decision = {
  timeZones: ['Europe/Berlin', 'Australia/Sydney'],
  rationale: 'The CI and shell script cover different environments.',
  evidence: [
    {
      file: evidenceFiles[0]!,
      observation: 'The matrix does not cover these zones.',
    },
  ],
};
export const tirionResult = {
  outcome: { status: 'completed' },
  exit_code: 0,
  final_text: JSON.stringify(decision),
  session_id: 'test-tirion-session',
  usage: { session: { input_tokens: 410, output_tokens: 75 } },
};

export function mockResult(
  command: SandboxRunCommand,
  response: unknown = tirionResult,
): SandboxCommandResult {
  const args = command.args ?? [];
  const file = args[args.indexOf('--result-file') + 1];
  if (!file) throw new Error('Missing mock result filename');
  writeFileSync(file, JSON.stringify(response));
  return { exitCode: 0, timedOut: false, stdout: '', stderr: '' };
}

export function mockReplay(beforeDocker?: () => void): Execute {
  const digest = `sha256:${'a'.repeat(64)}`;
  let builds = 0;
  return (tool, args) => {
    const ok = (stdout = '') => ({ exitCode: 0, output: '', stdout });
    if (tool === 'git') {
      if (args[2] === 'rev-parse')
        return ok(
          args[3]?.includes('v3.3.0')
            ? replayTarget.versions.buggy.sha
            : replayTarget.versions.fixed.sha,
        );
      if (args[2] === 'show') return ok(`fixture: ${args[3]}`);
      return ok();
    }
    beforeDocker?.();
    if (args[0] === 'image' && args[1] === 'inspect')
      return ok(
        args[3] === '{{.Id}}'
          ? digest
          : JSON.stringify([`node@${replayTarget.expectedImageDigest}`]),
      );
    if (args[0] === 'build') builds++;
    if (args[0] === 'run') {
      const fail =
        builds === 1 &&
        decision.timeZones.some((zone) => args.includes(`TZ=${zone}`));
      return fail
        ? { exitCode: 1, output: 'Test Files 1 failed\nTests 1 failed' }
        : { exitCode: 0, output: 'Test Files 1 passed\nTests 1 passed' };
    }
    return ok();
  };
}
