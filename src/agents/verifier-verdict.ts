import {
  classifyBugFailure,
  type FailureReason,
  type PatchTestEvidence,
} from './verifier-output.js';

export type TrialOutcome = {
  status: 'pass' | 'fail' | 'inconclusive';
  output: string;
  exitCode: number | null;
};
export type VerifierRun = TrialOutcome & {
  startedAt: string;
  finishedAt: string;
};
export const conditions = ['A', 'B', 'C'] as const;
export type Condition = (typeof conditions)[number];

export type VerdictInput = Record<Condition, readonly TrialOutcome[]> & {
  patchApplicable: boolean;
};
export type Verdict =
  | { status: 'accepted'; reason: 'bug_detected_only_on_buggy_tag' }
  | {
      status: 'rejected';
      reason:
        'patch_does_not_detect_bug' | 'false_alarm_on_fixed' | FailureReason;
    }
  | {
      status: 'inconclusive';
      reason: 'baseline_not_green' | 'infrastructure' | 'patch_not_applicable';
    };

export function decideVerdict(
  input: VerdictInput,
  evidence: PatchTestEvidence,
  repeats: number,
): Verdict {
  if (!input.patchApplicable)
    return { status: 'inconclusive', reason: 'patch_not_applicable' };
  if (
    conditions.some(
      (key) =>
        input[key].length !== repeats ||
        (key !== 'B' &&
          input[key].some(
            (run) =>
              run.status === 'inconclusive' ||
              run.status !== input[key][0]?.status,
          )),
    )
  ) {
    return { status: 'inconclusive', reason: 'infrastructure' };
  }
  if (input.A[0]?.status !== 'pass')
    return { status: 'inconclusive', reason: 'baseline_not_green' };
  for (const run of input.B) {
    if (run.status === 'inconclusive' || run.exitCode === null)
      return { status: 'rejected', reason: 'infrastructure_error' };
    if (run.exitCode === 0)
      return { status: 'rejected', reason: 'patch_does_not_detect_bug' };
    const reason = classifyBugFailure(run.output, evidence);
    if (reason) return { status: 'rejected', reason };
  }
  if (input.C[0]?.status === 'fail')
    return { status: 'rejected', reason: 'false_alarm_on_fixed' };
  return { status: 'accepted', reason: 'bug_detected_only_on_buggy_tag' };
}
