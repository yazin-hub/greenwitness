export interface PatchTestEvidence {
  commands: readonly string[];
  files: readonly string[];
}

export type FailureReason =
  'failure_unrelated' | 'failure_not_in_patch_test' | 'infrastructure_error';

const infrastructure =
  /\b(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find module|SyntaxError|TypeError|ReferenceError|timed?\s*out|timeout(?:error)?|ETIMEDOUT|killed|SIGKILL|SIGTERM)\b/iu;
const assertion =
  /^\s*(?:[\w.]*AssertionError\b|(?:Error \[)?ERR_ASSERTION\b)/u;
const stackLocation = /^([^\s()]+):\d+:\d+\)?$/u;

export function classifyBugFailure(
  output: string,
  evidence: PatchTestEvidence,
): FailureReason | null {
  if (infrastructure.test(output)) return 'infrastructure_error';
  const lines = output.split('\n');
  const assertionStart = lines.findIndex((line) => assertion.test(line));
  if (assertionStart < 0) return 'failure_unrelated';
  // If another command ran after the assertion, the assertion is not
  // attributable to the script's terminal failure.
  const lastTrace = lines.findLastIndex((line) => line.startsWith('+ '));
  if (lastTrace > assertionStart) return 'failure_not_in_patch_test';
  const next = lines.findIndex(
    (line, index) => index > assertionStart && assertion.test(line),
  );
  const assertionLines = lines.slice(
    assertionStart,
    next < 0 ? undefined : next,
  );
  if (
    !['actual', 'expected'].every((field) =>
      assertionLines.some(
        (line) =>
          line.trimStart().startsWith(`${field}:`) &&
          line
            .trim()
            .slice(field.length + 1)
            .trim(),
      ),
    )
  )
    return 'failure_unrelated';

  const traced = lines[lastTrace]?.slice(2);
  const inPatch = assertionLines.some((line) => {
    if (!line.startsWith(' ') && !line.startsWith('\t')) return false;
    const frame = line.trimStart();
    if (!frame.startsWith('at ')) return false;
    const namedFrame = frame.lastIndexOf(' (');
    const location = frame.slice(namedFrame === -1 ? 3 : namedFrame + 2);
    const path = stackLocation.exec(location)?.[1];
    return (
      path !== undefined &&
      evidence.files.some((file) => path === file || path.endsWith(`/${file}`))
    );
  });
  return traced && evidence.commands.includes(traced) && inPatch
    ? null
    : 'failure_not_in_patch_test';
}
