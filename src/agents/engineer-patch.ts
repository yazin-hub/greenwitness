import { canonicalZone } from './time-zone.js';
import type { PatchTestEvidence } from './verifier-output.js';

import { dateFnsPatchAllowlist } from '../runner/date-fns-target.js';

export const tzScript = dateFnsPatchAllowlist.script;
type PatchAllowlist = typeof dateFnsPatchAllowlist;

export interface PatchFile {
  path: string;
  added: number;
  removed: number;
}
export interface CandidatePatch {
  patch: string;
  files: PatchFile[];
}
export type PatchResult =
  | ({ status: 'ready'; testEvidence: PatchTestEvidence } & CandidatePatch)
  | { status: 'inconclusive'; reason: string };

function reject(reason: string): PatchResult {
  return { status: 'inconclusive', reason };
}

function allowedPath(path: string, policy: PatchAllowlist): boolean {
  return (
    path === policy.script ||
    (path.startsWith(policy.testDirectory) &&
      /^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/u.test(
        path.slice(policy.testDirectory.length),
      ))
  );
}

function isAppend(before: string, after: string, removed: number): boolean {
  // Both tags lack a terminal newline. Permit adding it without changing the existing line.
  const hasNewline = before.endsWith('\n');
  const prefix = hasNewline ? before : `${before}\n`;
  return (
    after.startsWith(prefix) &&
    after.length > prefix.length &&
    removed <= Number(!hasNewline)
  );
}

function inspectSection(section: string) {
  const [header = '', ...lines] = section.split('\n');
  const path = /^diff --git a\/([\w./-]+) b\/\1$/.exec(header)?.[1];
  const modes = lines.filter((line) =>
    /^(?:(?:new|deleted) file|(?:old|new) mode) /.test(line),
  );
  const firstHunk = lines.findIndex((line) => line.startsWith('@@ '));
  const changes = firstHunk < 0 ? [] : lines.slice(firstHunk);
  const added = changes.filter((line) => line.startsWith('+')).length;
  const removed = changes.filter((line) => line.startsWith('-')).length;
  const binary = lines.some((line) =>
    /^Binary files |^GIT binary patch$/.test(line),
  );
  return { path, modes, added, removed, binary };
}

function newTextFile(
  modes: string[],
  removed: number,
  binary: boolean,
): boolean {
  return (
    modes.length === 1 &&
    /^new file mode 100(?:644|755)$/.test(modes[0] ?? '') &&
    removed === 0 &&
    !binary
  );
}

const testCommand =
  /^env TZ=([A-Za-z][A-Za-z0-9_+/-]*) npx tsx \.\/([\w./-]+\.ts)$/u;

function allowedScriptLine(line: string, files: ReadonlySet<string>): boolean {
  if (/^[ \t]*(?:#.*)?$/u.test(line) || /^echo "[^"$`\\\r\n]*"$/u.test(line))
    return true;
  const match = testCommand.exec(line);
  return (
    !!match?.[1] &&
    !!match[2] &&
    files.has(match[2]) &&
    !!canonicalZone(match[1])
  );
}

export function validatePatch(
  patch: string,
  before: string,
  after: string,
  redact: (text: string) => string,
  policy = dateFnsPatchAllowlist,
): PatchResult {
  if (!patch.trim()) return reject('empty_patch');
  if (patch !== redact(patch)) return reject('unsafe_patch_content');
  const files: PatchFile[] = [];
  const seen = new Set<string>();
  for (const section of patch.split(/(?=^diff --git )/m)) {
    const { path, modes, added, removed, binary } = inspectSection(section);
    if (!path || seen.has(path) || !allowedPath(path, policy))
      return reject('path_not_allowed');
    seen.add(path);
    if (path === policy.script) {
      if (binary || modes.length || !isAppend(before, after, removed))
        return reject('script_not_append_only');
    } else if (!newTextFile(modes, removed, binary)) {
      return reject('dst_file_not_new_text');
    }
    files.push({ path, added, removed });
  }
  const changed = files.reduce(
    (total, { added, removed }) => total + added + removed,
    0,
  );
  if (!changed) return reject('empty_patch');
  if (changed > policy.maxChangedLines) return reject('patch_too_large');
  const offset = before.length + Number(!before.endsWith('\n'));
  const appended = seen.has(policy.script)
    ? after.slice(offset).split('\n')
    : [];
  seen.delete(policy.script);
  if (appended.some((line) => !allowedScriptLine(line, seen)))
    return reject('script_command_not_allowed');
  const upstream = new Set(before.split('\n'));
  const testEvidence = {
    commands: appended.filter(
      (line) => testCommand.test(line) && !upstream.has(line),
    ),
    files: [...seen],
  };
  return { status: 'ready', patch, files, testEvidence };
}
