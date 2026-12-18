import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInvestigation } from '../../src/runner/investigation.js';

const root = process.argv[2];
if (!root) throw new Error('Missing isolated fixture root.');
await runInvestigation(
  {
    root,
    directory: join(root, '.local', 'investigation'),
    baseline() {
      writeFileSync(join(root, 'baseline-entered'), 'yes');
      process.kill(process.pid, 'SIGKILL');
      throw new Error('SIGKILL unexpectedly returned control.');
    },
  },
  { mode: 'start' },
);
