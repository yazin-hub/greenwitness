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

it('preserves code-unit order within each matrix priority group and in failure signatures', () => {
  const mixed = ['a2', 'A2', 'a10', 'A10'];
  const jobs = matrix('B', mixed, ['base'], ['a2', 'A2']);
  expect(
    jobs
      .filter(({ version }) => version === 'buggy')
      .map(({ environment }) => environment.tz),
  ).toEqual(['A2', 'a2', 'A10', 'a10']);
  const signatures = analyze([
    {
      ...jobs[0]!,
      outcome: {
        status: 'fail',
        diagnostics: [],
        files: mixed.map((file) => ({
          file,
          status: 'fail',
          assertions: mixed.map((location) => ({ name: 'failure', location })),
        })),
      },
    },
  ]).signatures;
  const ordered = ['A10', 'A2', 'a10', 'a2'];
  expect(signatures[0]?.signature).toEqual(
    ordered.map((file) => [file, ordered]),
  );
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

it.each([
  ['- Expected\n+ Received\n- old\n+ new', 'old', 'new'],
  [
    'prefix\n- Expected \t\r\n \n+ Received\t \r\n\n- old\n+ new\nsuffix',
    'old',
    'new',
  ],
  ['- Expected + Received\n- old\n+ new', undefined, undefined],
  ['- Expected\n+ Received - old\n+ new', undefined, undefined],
  ['- Expected\n+ Received\n  - old\n+ new', undefined, undefined],
  [
    `- Expected${' '.repeat(7_000)}+ Received\n- old\n+ new`,
    undefined,
    undefined,
  ],
])('retains Vitest diff matching for case %#', (message, expected, actual) => {
  const entry = testFile('failed');
  entry.assertionResults[0]!.failureMessages = [message];
  const result = parseReport(
    JSON.stringify({ success: false, testResults: [entry] }),
    1,
  );
  const assertion = result.files[0]?.assertions[0];
  expect(assertion).toBeDefined();
  expect([assertion?.expected, assertion?.actual]).toEqual([expected, actual]);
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
  [1, 0, 'calls'],
  [0, 10, 'tokens'],
  [0, 0, undefined],
] as const)(
  'gates planner budgets at their exact limits',
  (calls, tokens, reason) => {
    expect(budgetReason({ calls, tokens }, { calls: 1, tokens: 10 })).toBe(
      reason,
    );
  },
);
