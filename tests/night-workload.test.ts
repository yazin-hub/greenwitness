import { expect, it } from 'vitest';
import type { Observation } from '../src/night/logic.js';
import {
  classifyFindings,
  pairJobs,
  plannerDue,
  reporterCommands,
} from '../src/night/workload.js';

it('plans each zone once for the specified pinned pair and stage', () => {
  expect(
    pairJobs(
      { version: 'v4.4.0', sha: 'sha', node: 'node:22', nodeImage: 'pin' },
      'B',
      ['Zulu', 'Zulu', 'Alpha', 'Beta'],
      2,
    ),
  ).toEqual([
    {
      stage: 'B',
      version: 'v4.4.0',
      environment: { tz: 'Alpha', nodeImage: 'pin' },
      repeat: 0,
    },
    {
      stage: 'B',
      version: 'v4.4.0',
      environment: { tz: 'Beta', nodeImage: 'pin' },
      repeat: 0,
    },
  ]);
});

it('orders pair jobs by code unit before applying the zone limit', () => {
  const pair = {
    version: 'v3.3.1',
    sha: 'sha',
    node: 'node:22',
    nodeImage: 'pin',
  };
  expect(
    pairJobs(pair, 'B', ['a2', 'A2', 'a10', 'A10', 'A2'], 3).map(
      ({ environment }) => environment.tz,
    ),
  ).toEqual(['A10', 'A2', 'a10']);
});

const observation = (
  version: string,
  nodeImage: string,
  status: 'pass' | 'fail' | 'inconclusive',
  repeat = 0,
  stage: 'A' | 'B' = 'B',
): Observation => ({
  stage,
  version,
  repeat,
  environment: { tz: 'UTC', nodeImage },
  outcome: {
    status,
    diagnostics: [],
    files:
      status === 'inconclusive'
        ? []
        : [{ file: 'test.ts', status, assertions: [] }],
  },
});

it('compares compatible evidence, flags latest failures, and separates stable, flaky, and unconfirmed repeats', () => {
  expect(
    classifyFindings([
      observation('v3.3.0', 'node20', 'fail'),
      observation('v3.3.0', 'node20', 'fail', 1),
      observation('v3.3.0', 'node20', 'fail', 2),
      observation('v3.3.1', 'node20', 'pass'),
      observation('v4.4.0', 'node20', 'fail'),
      observation('v4.4.0', 'node20', 'pass', 1),
      observation('v4.4.0', 'node22', 'pass'),
      observation('v4.4.0', 'node18', 'fail'),
      observation('v4.4.0', 'node18', 'inconclusive', 1),
    ]),
  ).toEqual([
    {
      file: 'test.ts',
      zone: 'UTC',
      classifications: [
        'still_failing_latest',
        'candidate_regression',
        'brittle_or_drift',
        'flaky',
      ],
      failures: [
        {
          version: 'v3.3.0',
          nodeImage: 'node20',
          stage: 'B',
          confirmation: 'stable',
        },
        {
          version: 'v4.4.0',
          nodeImage: 'node20',
          stage: 'B',
          confirmation: 'flaky',
        },
        {
          version: 'v4.4.0',
          nodeImage: 'node18',
          stage: 'B',
          confirmation: 'unconfirmed',
        },
      ],
    },
  ]);
});

it('does not compare a different stage or treat absent files as passing', () => {
  expect(
    classifyFindings([
      observation('v3.3.0', 'node20', 'fail'),
      observation('v3.3.1', 'node20', 'pass', 0, 'A'),
      observation('v3.3.1', 'node20', 'inconclusive'),
    ])[0]?.classifications,
  ).toEqual([]);
});

it('runs the planner only at the elapsed-time threshold', () => {
  expect(plannerDue(179_999, 0, 3)).toBe(false);
  expect(plannerDue(180_000, 0, 3)).toBe(true);
});

it('tries JSON via the default config and repository configs with version-appropriate worker flags', () => {
  const flags = ['--reporter=json', '--outputFile=/out/report.json'];
  expect(
    reporterCommands(
      ['vitest.config.ts', 'vitest.unit.config.mts', 'other.ts'],
      3,
    ),
  ).toEqual([
    ['node_modules/.bin/vitest', 'run', ...flags, '--maxWorkers=2'],
    [
      'node_modules/.bin/vitest',
      'run',
      ...flags,
      '--maxWorkers=2',
      '--config',
      'vitest.unit.config.mts',
    ],
  ]);
  expect(reporterCommands([], 0)).toEqual([
    ['node_modules/.bin/vitest', 'run', ...flags],
  ]);
});
