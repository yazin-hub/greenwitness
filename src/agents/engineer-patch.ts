export const tzScript = 'scripts/test/tz.sh';
const limit = 150;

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
  | ({ status: 'ready' } & CandidatePatch)
  | { status: 'inconclusive'; reason: string };

function reject(reason: string): PatchResult {
  return { status: 'inconclusive', reason };
}

function allowedPath(path: string): boolean {
  return (
    path === tzScript ||
    /^test\/dst\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/.test(path)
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

export function validatePatch(
  patch: string,
  before: string,
  after: string,
  redact: (text: string) => string,
): PatchResult {
  if (!patch.trim()) return reject('empty_patch');
  if (patch !== redact(patch)) return reject('unsafe_patch_content');
  const files: PatchFile[] = [];
  const seen = new Set<string>();
  for (const section of patch.split(/(?=^diff --git )/m)) {
    const { path, modes, added, removed, binary } = inspectSection(section);
    if (!path || seen.has(path) || !allowedPath(path))
      return reject('path_not_allowed');
    seen.add(path);
    if (path === tzScript) {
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
  if (changed > limit) return reject('patch_too_large');
  return { status: 'ready', patch, files };
}
