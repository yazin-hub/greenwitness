import { describe, expect, it } from 'vitest';
import { parseCoverage, rankCandidates } from '../src/experiments/coverage.js';

const a = 'src/a.ts';
const b = 'src/b.ts';
const record = (file: string, data: string) =>
  `SF:${file}\n${data}\nend_of_record\n`;

describe('LCOV line evidence', () => {
  it('distinguishes a missing file, coverable lines with zero hits, and no coverable lines', () => {
    const result = parseCoverage(
      record(a, 'DA:4,0\nLF:1\nLH:0') + record(b, 'LF:0\nLH:0'),
      '/repo',
      [a, b, 'src/missing.ts'],
    );
    expect(result.missing).toEqual(['src/missing.ts']);
    expect(result.files).toMatchObject([
      { percent: 0, uncovered: [4] },
      { percent: null, uncovered: [] },
    ]);
    expect(result).toMatchObject({ lines: 1, covered: 0, percent: 0 });
  });

  it('ranks by uncovered line count, then lowest coverage, then path', () => {
    const c = 'src/c.ts';
    const d = 'src/d.ts';
    const result = parseCoverage(
      record(a, 'DA:4,0\nDA:3,1') +
        record(b, 'DA:9,0') +
        record(c, 'DA:7,0\nDA:2,0\nDA:5,1') +
        record(d, 'DA:1,0'),
      '/repo',
      [a, b, c, d],
    );
    expect(
      rankCandidates(result.files).map(({ file, uncovered }) => [
        file,
        uncovered,
      ]),
    ).toEqual([
      [c, [2, 7]],
      [b, [9]],
      [d, [1]],
      [a, [4]],
    ]);
  });

  it('reads absolute paths and CRLF line endings while ignoring LCOV branch metadata', () => {
    const text =
      'TN:fixture\r\nSF:/repo/src/a.ts\r\nDA:1,2,sum\r\nBRDA:1,0,0,2\r\nBRF:1\r\nBRH:1\r\nend_of_record\r\n';
    expect(parseCoverage(text, '/repo', [a])).toMatchObject({
      files: [{ file: a, lines: 1, covered: 1, percent: 100, uncovered: [] }],
      missing: [],
    });
  });

  it.each([
    '',
    'SF:src/a.ts\nDA:1,1',
    record(a, 'DA:1,-1'),
    record(a, 'DA:1,1\nDA:1,0'),
    record(a, 'DA:1,1\nLH:0'),
    record(a, 'DA:1,1\nLF:1\nLF:1'),
    record(a, 'LF:9007199254740992'),
    record(a, 'LF:not-a-number'),
    record(a, 'DA:1,1\nUNKNOWN:1'),
    record('../other.ts', 'DA:1,1'),
    record(a, 'LF:0') + record(a, 'LF:0'),
  ])('rejects invalid LCOV %j', (text) => {
    expect(() => parseCoverage(text, '/repo', [a])).toThrow('Invalid LCOV');
  });
});
