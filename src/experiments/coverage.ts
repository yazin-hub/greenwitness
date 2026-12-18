import { isAbsolute, relative, resolve } from 'node:path';

export type FileCoverage = {
  file: string;
  lines: number;
  covered: number;
  percent: number | null;
  uncovered: number[];
};

export function parseCoverage(text: string, root: string, sources: string[]) {
  const expected = new Set(sources);
  const files = new Map<string, FileCoverage>();
  let file: string | undefined;
  let hits = new Map<number, number>();
  let totals = new Map<string, number>();
  const reject = (): never => {
    throw new Error('Invalid LCOV source or line data.');
  };
  for (const line of text.split(/\r?\n/)) {
    if (line === '' || (file === undefined && line.startsWith('TN:'))) continue;
    if (line.startsWith('SF:')) {
      if (file !== undefined) reject();
      const path = line.slice(3);
      file = relative(root, isAbsolute(path) ? path : resolve(root, path));
      if (!expected.has(file) || files.has(file)) reject();
      continue;
    }
    if (file === undefined) reject();
    if (line === 'end_of_record') {
      const uncovered = [...hits]
        .filter(([, count]) => count === 0)
        .map(([lineNumber]) => lineNumber)
        .sort((a, b) => a - b);
      const lines = hits.size;
      const covered = lines - uncovered.length;
      if (
        (totals.has('LF') && totals.get('LF') !== lines) ||
        (totals.has('LH') && totals.get('LH') !== covered)
      )
        reject();
      files.set(file!, {
        file: file!,
        lines,
        covered,
        percent: lines === 0 ? null : (covered / lines) * 100,
        uncovered,
      });
      file = undefined;
      hits = new Map();
      totals = new Map();
    } else if (line.startsWith('DA:')) {
      const match = /^DA:([1-9]\d*),(\d+)(?:,[^,]+)?$/.exec(line);
      const number = Number(match?.[1]);
      const count = Number(match?.[2]);
      if (
        !Number.isSafeInteger(number) ||
        !Number.isSafeInteger(count) ||
        hits.has(number)
      )
        reject();
      hits.set(number, count);
    } else if (/^L[FH]:/.test(line)) {
      const key = line.slice(0, 2);
      const value = Number(line.slice(3));
      if (
        !/^\d+$/.test(line.slice(3)) ||
        !Number.isSafeInteger(value) ||
        totals.has(key)
      )
        reject();
      totals.set(key, value);
    } else if (!/^(?:FN|FNDA|FNF|FNH|BRDA|BRF|BRH):/.test(line)) reject();
  }
  if (file !== undefined || files.size === 0) reject();
  const entries = [...files.values()].sort((a, b) =>
    a.file.localeCompare(b.file),
  );
  const missing = sources.filter((source) => !files.has(source));
  const lines = entries.reduce((sum, entry) => sum + entry.lines, 0);
  const covered = entries.reduce((sum, entry) => sum + entry.covered, 0);
  return {
    files: entries,
    missing,
    lines,
    covered,
    percent: lines === 0 ? null : (covered / lines) * 100,
  };
}

export function rankCandidates(files: FileCoverage[]) {
  return files
    .filter(({ uncovered }) => uncovered.length > 0)
    .sort(
      (a, b) =>
        b.uncovered.length - a.uncovered.length ||
        (a.percent ?? 100) - (b.percent ?? 100) ||
        a.file.localeCompare(b.file),
    );
}
