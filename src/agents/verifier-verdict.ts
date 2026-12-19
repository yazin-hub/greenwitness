export type VerifierRun = {
  status: 'pass' | 'fail' | 'inconclusive';
  output: string;
};
export const conditions = ['A', 'B', 'C'] as const;
export type Condition = (typeof conditions)[number];
export const repeats = 3;
export type VerdictInput = Record<Condition, readonly VerifierRun[]> & {
  patchApplicable: boolean;
};
export type Verdict =
  | { status: 'accepted'; reason: 'bug_detected_only_on_buggy_tag' }
  | {
      status: 'rejected';
      reason:
        | 'patch_does_not_detect_bug'
        | 'failure_unrelated'
        | 'false_alarm_on_fixed';
    }
  | {
      status: 'inconclusive';
      reason: 'baseline_not_green' | 'infrastructure' | 'patch_not_applicable';
    };

export function decideVerdict(input: VerdictInput): Verdict {
  if (!input.patchApplicable)
    return { status: 'inconclusive', reason: 'patch_not_applicable' };
  if (
    conditions.some(
      (key) =>
        input[key].length !== repeats ||
        input[key].some(
          (run) =>
            run.status === 'inconclusive' ||
            run.status !== input[key][0]?.status,
        ),
    )
  ) {
    return { status: 'inconclusive', reason: 'infrastructure' };
  }
  if (input.A[0]?.status !== 'pass')
    return { status: 'inconclusive', reason: 'baseline_not_green' };
  if (input.B[0]?.status === 'pass')
    return { status: 'rejected', reason: 'patch_does_not_detect_bug' };
  if (input.B.some((run) => !/\b(?:getISOWeek|getWeek)\b/.test(run.output)))
    return { status: 'rejected', reason: 'failure_unrelated' };
  if (input.C[0]?.status === 'fail')
    return { status: 'rejected', reason: 'false_alarm_on_fixed' };
  return { status: 'accepted', reason: 'bug_detected_only_on_buggy_tag' };
}
