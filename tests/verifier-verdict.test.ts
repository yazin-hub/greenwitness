import { describe, expect, it } from 'vitest';
import {
  decideVerdict,
  type TrialOutcome,
  type VerdictInput,
} from '../src/agents/verifier-verdict.js';

const file = 'test/dst/example.ts';
const command = `env TZ=UTC npx tsx ./${file}`;
const evidence = { commands: [command], files: [file] };
const pass: TrialOutcome = { status: 'pass', exitCode: 0, output: '' };
const fail: TrialOutcome = {
  status: 'fail',
  exitCode: 1,
  output: `+ ${command}\nAssertionError: failed\n    at assert (/replay/${file}:1:1)\n  actual: 16,\n  expected: 17,`,
};
const repeat = (run: TrialOutcome) => [run, run, run];
const green: VerdictInput = {
  A: repeat(pass),
  B: repeat(fail),
  C: repeat(pass),
  patchApplicable: true,
};

describe('Verifier verdict', () => {
  it.each([
    [
      'accepts a relevant failure on the buggy tag',
      {},
      'accepted',
      'bug_detected_only_on_buggy_tag',
    ],
    [
      'accepts a nonzero exit other than 1',
      { B: repeat({ ...fail, exitCode: 2 }) },
      'accepted',
      'bug_detected_only_on_buggy_tag',
    ],
    [
      'requires a green baseline',
      { A: repeat(fail) },
      'inconclusive',
      'baseline_not_green',
    ],
    [
      'rejects a passing patch on buggy code',
      { B: repeat(pass) },
      'rejected',
      'patch_does_not_detect_bug',
    ],
    [
      'rejects an unrelated failure',
      { B: repeat({ ...fail, output: 'Other assertion' }) },
      'rejected',
      'failure_unrelated',
    ],
    [
      'rejects if even one failure is unrelated',
      { B: [fail, fail, { ...fail, output: 'Other assertion' }] },
      'rejected',
      'failure_unrelated',
    ],
    [
      'rejects a false alarm on fixed code',
      { C: repeat(fail) },
      'rejected',
      'false_alarm_on_fixed',
    ],
    [
      'requires all repeats',
      { C: [pass, pass] },
      'inconclusive',
      'infrastructure',
    ],
    [
      'rejects if even one B repeat exits zero',
      { B: [fail, { ...fail, exitCode: 0 }, fail] },
      'rejected',
      'patch_does_not_detect_bug',
    ],
    [
      'does not count infrastructure failures as test failures',
      { A: repeat({ ...pass, status: 'inconclusive', exitCode: null }) },
      'inconclusive',
      'infrastructure',
    ],
    [
      'handles patch application failure before any runs',
      { patchApplicable: false, A: [], B: [], C: [] },
      'inconclusive',
      'patch_not_applicable',
    ],
  ] satisfies [string, Partial<VerdictInput>, string, string][])(
    '%s',
    (_name, overrides, status, reason) => {
      expect(decideVerdict({ ...green, ...overrides }, evidence, 3)).toEqual({
        status,
        reason,
      });
    },
  );
});
