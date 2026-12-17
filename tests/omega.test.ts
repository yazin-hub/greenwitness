import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';

it('loads the published Omega ESM entry points in Node without credentials or agents', () => {
  const script = `
    import assert from 'node:assert/strict';
    const packages = ['@future-agi/omega-core', '@future-agi/omega-sdk', '@future-agi/omega-memory'];
    for (const name of packages) {
      const entryPoint = await import(name);
      assert.ok(Object.keys(entryPoint).length > 0, name);
    }
  `;
  const { error, signal, status, stdout, stderr } = spawnSync(
    process.execPath,
    ['--input-type=module'],
    {
      input: script,
      env: { NODE_ENV: 'test', OMEGA_TELEMETRY: '0' },
      timeout: 10_000,
      encoding: 'utf8',
    },
  );

  expect(
    { error, signal, status },
    `Omega import check failed.\nstdout:\n${stdout ?? ''}\nstderr:\n${stderr ?? ''}`,
  ).toEqual({ error: undefined, signal: null, status: 0 });
});
