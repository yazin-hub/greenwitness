import { expect, it } from 'vitest';
import { engineerPrompt } from '../src/agents/engineer.js';
import { investigatorPrompt } from '../src/agents/investigator.js';
import { dateFnsFunctionTarget } from '../src/runner/date-fns-target.js';
import { replayTarget } from '../src/runner/replay-target.js';

it('derives evidence and test paths for another date-fns function', () => {
  const target = dateFnsFunctionTarget('differenceInDays');
  expect(target).toMatchObject({
    id: 'date-fns-differenceindays',
    functionName: 'differenceInDays',
    testFile: 'src/differenceInDays/test.ts',
    evidenceFiles: expect.arrayContaining([
      'src/differenceInDays/index.ts',
      'src/differenceInDays/test.ts',
    ]),
    engineerFiles: expect.arrayContaining([
      'src/differenceInDays/index.ts',
      'src/differenceInDays/test.ts',
    ]),
    versions: replayTarget.versions,
    image: replayTarget.image,
    expectedImageDigest: replayTarget.expectedImageDigest,
    patchAllowlist: {
      script: 'scripts/test/tz.sh',
      testDirectory: 'test/dst/',
      maxChangedLines: 150,
    },
    verifier: { repeats: 3, timeoutMs: 90_000 },
  });
});

it.each(['../getISOWeek', '', 'add Days'])(
  'rejects an invalid function name: %s',
  (name) => {
    expect(() => dateFnsFunctionTarget(name)).toThrow(
      'Invalid date-fns function name',
    );
  },
);

it('preserves the existing ISO-week target', () => {
  expect(replayTarget).toEqual(dateFnsFunctionTarget('getISOWeek'));
});

it('asks the Investigator about the configured source and tests', () => {
  const prompt = investigatorPrompt(dateFnsFunctionTarget('addDays'));
  expect(prompt.version).toBe('date-fns-adddays-investigator-v1');
  expect(prompt.text).toContain(
    'Which runtime environments (IANA time zones) should src/addDays/test.ts',
  );
  expect(prompt.text).toContain('- src/addDays/index.ts');
  expect(prompt.text).not.toContain('getISOWeek');
});

it('asks the Engineer to test the configured function within its allowlist', () => {
  const prompt = engineerPrompt(dateFnsFunctionTarget('addDays'));
  expect(prompt.version).toBe('date-fns-adddays-engineer-v1');
  expect(prompt.text).toContain('addDays');
  expect(prompt.text).toContain('scripts/test/tz.sh');
  expect(prompt.text).toContain('150');
});
