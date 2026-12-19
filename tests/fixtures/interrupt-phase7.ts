import { LocalSandbox } from '@future-agi/omega-core';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { localPhase7 } from '../../src/runner/greenwitness.js';
import { mockAgent, mockPhase7 } from './phase7.js';

const [, , root, home] = process.argv;
if (!root || !home) throw new Error('Missing fixture arguments');
LocalSandbox.prototype.run = async (command) => mockAgent(command);
await localPhase7({
  root,
  home,
  command: {},
  onStart: (id) => writeFileSync(join(root, 'phase7-id'), id),
  execute: mockPhase7(0, () => {
    process.kill(process.pid, 'SIGKILL');
  }),
});
