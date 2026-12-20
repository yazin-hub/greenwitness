import { expect, it } from 'vitest';
import {
  analyze,
  budgetReason,
  matrix,
  parseReport,
  plannerOrder,
} from '../src/night/logic.js';

const file = 'src/getISOWeek/test.ts';
const testFile = (status: string) => ({
  name: `/home/node/replay/${file}`,
  status,
  message: '',
  assertionResults:
    status === 'failed'
      ? [
          {
            fullName: 'calendar week',
            status,
            location: { line: 14, column: 3 },
            failureMessages: [
              'AssertionError: expected 2 to equal 1\n- Expected\n+ Received\n\n- 1\n+ 2\n at /home/node/replay/src/getISOWeek/test.ts:14:3\nTOKEN=secret-value',
            ],
          },
        ]
      : [],
});
const report = (status: string) =>
  JSON.stringify({
    success: status === 'passed',
    testResults: [testFile(status)],
  });

it('queues deterministic historical and extra image workloads, prioritizing Stage A failures before limiting', () => {
  expect(
    matrix('A', ['Z', 'A'], ['base']).map((job) => job.environment.tz),
  ).toEqual(['A', 'A', 'Z', 'Z']);
  expect(
    matrix('B', ['Z', 'A', 'B'], ['base', 'extra'], ['Z'], 2).map((job) => [
      job.environment.tz,
      job.environment.nodeImage,
      job.version,
    ]),
  ).toEqual([
    ['Z', 'base', 'buggy'],
    ['Z', 'base', 'fixed'],
    ['Z', 'extra', 'buggy'],
    ['Z', 'extra', 'fixed'],
    ['A', 'base', 'buggy'],
    ['A', 'base', 'fixed'],
    ['A', 'extra', 'buggy'],
    ['A', 'extra', 'fixed'],
  ]);
});

it('keeps per-file pass and structured, redacted failure evidence', () => {
  expect(parseReport(report('passed'), 0, [], file)).toMatchObject({
    status: 'pass',
    files: [{ file, status: 'pass' }],
  });
  const failure = parseReport(report('failed'), 1);
  expect(failure).toMatchObject({
    status: 'fail',
    files: [
      {
        file,
        status: 'fail',
        assertions: [
          {
            name: 'calendar week',
            expected: '1',
            actual: '2',
            location: `${file}:14:3`,
          },
        ],
      },
    ],
  });
  expect(JSON.stringify(failure)).not.toMatch(/secret-value|\/home\/node/u);
});

it('attributes historical Vitest file-collection errors without pretending they are assertions', () => {
  const oldReport = JSON.stringify({
    success: false,
    testResults: [
      { ...testFile('passed'), message: 'Failed to collect: TOKEN=hidden' },
    ],
  });
  expect(parseReport(oldReport, 1)).toEqual({
    status: 'fail',
    files: [{ file, status: 'fail', assertions: [] }],
    diagnostics: ['Failed to collect: TOKEN=[redacted]'],
  });
});

it.each([
  undefined,
  '{"testResults":[',
  '{}',
  '{"success":true,"testResults":[]}',
  report('failed'),
])('does not infer pass or fail from invalid evidence: %s', (text) => {
  expect(parseReport(text, 0).status).toBe('inconclusive');
});

it('rejects a failed process without test-file failure and a targeted report for another file', () => {
  expect(parseReport(report('passed'), 1).status).toBe('inconclusive');
  expect(parseReport(report('failed'), 1, [], 'different.ts').status).toBe(
    'inconclusive',
  );
});

it('classifies all three pairings, not missing comparisons, and groups equal signatures', () => {
  const observations = matrix('B', ['A', 'B', 'C', 'D', 'E'], ['base']).map(
    (job) => ({
      ...job,
      outcome:
        job.environment.tz === 'E' && job.version === 'fixed'
          ? parseReport(undefined, null)
          : job.environment.tz === 'C' ||
              (job.environment.tz === 'D'
                ? job.version === 'fixed'
                : job.version === 'buggy')
            ? parseReport(report('failed'), 1)
            : parseReport(report('passed'), 0),
    }),
  );
  const summary = analyze(observations);
  expect(summary.classifications).toEqual(
    [
      'candidate_regression',
      'candidate_regression',
      'brittle_or_drift',
      'fixed_only_failure',
    ].map((classification, index) =>
      expect.objectContaining({
        classification,
        file,
        environment: { tz: ['A', 'B', 'C', 'D'][index], nodeImage: 'base' },
      }),
    ),
  );
  expect(summary.signatures).toContainEqual(
    expect.objectContaining({
      signature: [[file, [`${file}:14:3`]]],
      environments: expect.arrayContaining([
        { tz: 'A', nodeImage: 'base' },
        { tz: 'B', nodeImage: 'base' },
      ]),
    }),
  );
});

it('groups a fully passing environment under the empty signature, not an inconclusive one', () => {
  const observations = matrix(
    'B',
    ['Asia/Tokyo', 'Europe/London'],
    ['base'],
  ).map((job) => ({
    ...job,
    outcome:
      job.environment.tz === 'Asia/Tokyo'
        ? parseReport(report('passed'), 0)
        : parseReport(undefined, null),
  }));
  expect(analyze(observations).signatures).toEqual([
    { signature: [], environments: [{ tz: 'Asia/Tokyo', nodeImage: 'base' }] },
  ]);
});

it.each([
  'oops',
  '{"order":[1]}',
  '{"order":[1,1]}',
  '{"order":[1,3]}',
  '{"order":[1,2,3]}',
  '{"order":[1,2],"extra":true}',
])('falls back for invalid planner response %s', (text) => {
  expect(plannerOrder(text, [1, 2])).toBeUndefined();
});

it('allows a full permutation', () => {
  expect(plannerOrder('{"order":[2,1]}', [1, 2])).toEqual([2, 1]);
});

it.each([
  [1, 0, 0, 0, 'calls'],
  [0, 10, 0, 0, 'tokens'],
  [0, 0, 100, 0, 'wall-clock'],
  [0, 0, 0, 1, 'unreported usage'],
  [0, 0, 0, 0, undefined],
] as const)(
  'gates planner budgets at their exact limits',
  (calls, tokens, elapsedMs, unknown, reason) => {
    expect(
      budgetReason(
        { calls, tokens, elapsedMs, unknown },
        { calls: 1, tokens: 10, wallMs: 100 },
      ),
    ).toBe(reason);
  },
);
