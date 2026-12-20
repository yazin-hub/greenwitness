export const dateFnsPatchAllowlist = {
  script: 'scripts/test/tz.sh',
  testDirectory: 'test/dst/',
  maxChangedLines: 150,
};

export const dateFnsVerifier = { repeats: 3, timeoutMs: 90_000 };

export function dateFnsFunctionTarget(functionName: string) {
  if (!/^[A-Za-z][A-Za-z0-9]*$/u.test(functionName))
    throw new Error('Invalid date-fns function name.');
  const sourceFile = `src/${functionName}/index.ts`;
  const testFile = `src/${functionName}/test.ts`;
  const { script, testDirectory } = dateFnsPatchAllowlist;
  return {
    id: `date-fns-${functionName.toLowerCase().replace(/^getisoweek$/u, 'isoweek')}`,
    repo: 'https://github.com/date-fns/date-fns' as const,
    versions: {
      buggy: { tag: 'v3.3.0', sha: '3e4af151a9e31cb400f0b95f5ccbf5cac6bc081b' },
      fixed: { tag: 'v3.3.1', sha: '35c18587805aa0e8cc780c87ebd2f961dcfe8a76' },
    },
    fix: '29394724f78d2c0ff23b3c6a9c93965eb5b0ac66',
    functionName,
    testFile,
    evidenceFiles: [
      '.github/workflows/node_tests.yaml',
      script,
      sourceFile,
      testFile,
    ],
    engineerFiles: [
      script,
      `${testDirectory}eachDayOfInterval/basic.ts`,
      `${testDirectory}parseISO/basic.ts`,
      sourceFile,
      testFile,
    ],
    patchAllowlist: { ...dateFnsPatchAllowlist },
    verifier: { ...dateFnsVerifier },
    zones: ['UTC', 'America/New_York', 'Asia/Kolkata'],
    repeats: 3 as const,
    image: 'node:20.11.0-bookworm-slim',
    expectedImageDigest:
      'sha256:ecc9a2581f8588014a49a523a9ed146d27963f6d988d11bd16bbdcb3598f5f98',
  };
}
