import { LocalSandbox } from '@future-agi/omega-core';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  evidenceFiles,
  investigatorPromptV1,
  investigateWithTirion,
} from '../src/agents/investigator.js';
import { replayTarget } from '../src/runner/replay-target.js';
import {
  decision,
  mockReplay,
  mockResult,
  tirionResult,
} from './fixtures/tirion-replay.js';

let workspace: string;
beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'greenwitness-investigator-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(workspace, { recursive: true, force: true });
});

function options() {
  return {
    execute: vi.fn(mockReplay()),
    mirror: '/fixture/mirror',
    workspace,
    pathsToRedact: [workspace],
    record: vi.fn(),
  };
}

it('supervises Tirion in an isolated read-only evidence bundle and records the redacted result', async () => {
  const evidence = vi.fn();
  const run = vi
    .spyOn(LocalSandbox.prototype, 'run')
    .mockImplementation(async (command) => {
      const cwd = join(dirname(command.args![5]!), command.cwd!);
      evidence(
        cwd,
        evidenceFiles.map((file) => ({
          mode: lstatSync(join(cwd, file)).mode & 0o777,
          content: readFileSync(join(cwd, file), 'utf8'),
        })),
        existsSync(join(cwd, '.git')),
      );
      return mockResult(command, {
        ...tirionResult,
        final_text: JSON.stringify({
          ...decision,
          rationale: 'TOKEN=private-value',
        }),
      });
    });
  const config = options();
  expect(await investigateWithTirion(config)).toEqual({
    status: 'accepted',
    decision: { ...decision, rationale: 'TOKEN=[redacted]' },
  });
  expect(run).toHaveBeenCalledOnce();
  expect(run).toHaveBeenCalledWith(
    expect.objectContaining({
      command: 'tirion',
      cwd: 'evidence',
      timeoutMs: 185_000,
      args: [
        '--prompt',
        investigatorPromptV1.text,
        '--format',
        'result-json',
        '--result-file',
        expect.any(String),
        '--timeout',
        '180',
        '--prompt-permission-mode',
        'fail-on-ask',
      ],
    }),
  );
  expect(evidence).toHaveBeenCalledExactlyOnceWith(
    expect.any(String),
    evidenceFiles.map((file) => ({
      mode: 0o444,
      content: expect.stringContaining(
        `${replayTarget.versions.buggy.sha}:${file}`,
      ),
    })),
    false,
  );
  expect(existsSync(evidence.mock.calls[0]?.[0])).toBe(false);
  expect(investigatorPromptV1.text).not.toMatch(
    /New York|New_York|\bDST\b|daylight saving|rounding|\bfix\b|expected outcome/iu,
  );
  expect(config.record).toHaveBeenCalledExactlyOnceWith({
    attempt: 1,
    promptVersion: investigatorPromptV1.version,
    sessionId: tirionResult.session_id,
    durationMs: expect.any(Number),
    inputTokens: 410,
    outputTokens: 75,
    rawFinalText: expect.stringContaining('TOKEN=[redacted]'),
    failure: null,
  });
});

it('retries invalid final JSON exactly once, then accepts a valid response', async () => {
  const run = vi
    .spyOn(LocalSandbox.prototype, 'run')
    .mockImplementationOnce(async (command) =>
      mockResult(command, { ...tirionResult, final_text: 'not JSON' }),
    )
    .mockImplementation(async (command) => mockResult(command));
  const config = options();
  expect(await investigateWithTirion(config)).toEqual({
    status: 'accepted',
    decision,
  });
  expect(run).toHaveBeenCalledTimes(2);
  expect(config.record).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({
      attempt: 1,
      rawFinalText: 'not JSON',
      failure: expect.stringMatching(/invalid/),
    }),
  );
  expect(config.record).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({ attempt: 2, failure: null }),
  );
});

it.each([
  ['non-completed status', { outcome: { status: 'failed' } }],
  ['nonzero result code', { exit_code: 1 }],
  [
    'hallucinated evidence file',
    {
      final_text: JSON.stringify({
        ...decision,
        evidence: [{ file: 'README.md', observation: 'invented' }],
      }),
    },
  ],
  [
    'invalid zone',
    {
      final_text: JSON.stringify({
        ...decision,
        timeZones: ['Europe/Berlin', 'Moon/Base'],
      }),
    },
  ],
  [
    'numeric offset',
    {
      final_text: JSON.stringify({
        ...decision,
        timeZones: ['Europe/Berlin', '+02:00'],
      }),
    },
  ],
  [
    'duplicate zone alias',
    {
      final_text: JSON.stringify({
        ...decision,
        timeZones: ['UTC', 'Etc/UTC'],
      }),
    },
  ],
])(
  'rejects %s and stops without a decision after two attempts',
  async (_, override) => {
    const run = vi
      .spyOn(LocalSandbox.prototype, 'run')
      .mockImplementation(async (command) =>
        mockResult(command, { ...tirionResult, ...override }),
      );
    const config = options();
    expect(await investigateWithTirion(config)).toEqual({
      status: 'inconclusive',
      reason: expect.any(String),
    });
    expect(run).toHaveBeenCalledTimes(2);
    expect(config.record).toHaveBeenCalledTimes(2);
    expect(config.record).toHaveBeenLastCalledWith(
      expect.objectContaining({ failure: expect.any(String) }),
    );
  },
);

it('rejects a nonzero process exit even when the envelope claims completion', async () => {
  vi.spyOn(LocalSandbox.prototype, 'run').mockImplementation(
    async (command) => ({ ...mockResult(command), exitCode: 1 }),
  );
  expect(await investigateWithTirion(options())).toMatchObject({
    status: 'inconclusive',
  });
});

it('does not launch Tirion without verified cached evidence', async () => {
  const run = vi
    .spyOn(LocalSandbox.prototype, 'run')
    .mockRejectedValue(new Error('Unexpected launch'));
  const config = options();
  config.execute.mockReturnValue({ exitCode: 1, output: 'private diagnostic' });
  expect(await investigateWithTirion(config)).toMatchObject({
    status: 'inconclusive',
    reason: expect.stringContaining('populate the cache'),
  });
  expect(run).not.toHaveBeenCalled();
});
