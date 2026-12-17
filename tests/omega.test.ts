import { execFileSync } from 'node:child_process';
import { it } from 'vitest';

it('loads the published Omega ESM entry points in Node without credentials or agents', () => {
  const script = `
    import assert from 'node:assert/strict';
    const packages = ['@future-agi/omega-core', '@future-agi/omega-sdk', '@future-agi/omega-memory'];
    for (const name of packages) {
      const entryPoint = await import(name);
      assert.ok(Object.keys(entryPoint).length > 0, name);
    }
  `;
  execFileSync(process.execPath, ['--input-type=module'], {
    input: script,
    env: { NODE_ENV: 'test', OMEGA_TELEMETRY: '0' },
    timeout: 10_000,
  });
});
