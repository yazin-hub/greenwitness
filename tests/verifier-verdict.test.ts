import { describe, expect, it } from 'vitest';
import {
  decideVerdict,
  type VerifierRun,
  type VerdictInput,
} from '../src/agents/verifier-verdict.js';

const pass: VerifierRun = { status: 'pass', output: '' };
const fail: VerifierRun = {
  status: 'fail',
  output: 'AssertionError in getISOWeek',
};
const repeat = (run: VerifierRun) => [run, run, run];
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
      'also recognizes getWeek',
      { B: repeat({ status: 'fail', output: 'getWeek failed' }) },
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
      { B: repeat({ status: 'fail', output: 'Other assertion' }) },
      'rejected',
      'failure_unrelated',
    ],
    [
      'rejects if even one failure is unrelated',
      { B: [fail, fail, { status: 'fail', output: 'Other assertion' }] },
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
      'requires unanimous repeats',
      { B: [fail, pass, fail] },
      'inconclusive',
      'infrastructure',
    ],
    [
      'does not count infrastructure failures as test failures',
      { A: repeat({ status: 'inconclusive', output: '' }) },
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
      expect(decideVerdict({ ...green, ...overrides })).toEqual({
        status,
        reason,
      });
    },
  );
});
