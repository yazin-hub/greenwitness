import { LocalSandbox } from '@future-agi/omega-core';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { localTirionReplay } from '../../src/runner/replay.js';
import { mockReplay, mockResult } from './tirion-replay.js';

const [, , root, home] = process.argv;
if (!root || !home) throw new Error('Missing replay fixture paths.');

LocalSandbox.prototype.run = async (command) => mockResult(command);
const execute = mockReplay(() => process.kill(process.pid, 'SIGKILL'));
await localTirionReplay(root, home, execute, (id) =>
  writeFileSync(join(root, 'replay-id'), id),
);
