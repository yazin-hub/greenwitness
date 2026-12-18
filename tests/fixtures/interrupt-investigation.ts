import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInvestigation } from '../../src/runner/investigation.js';
import { InvestigationStore } from '../../src/storage/investigation-store.js';

const root = process.argv[2];
if (!root) throw new Error('Missing isolated fixture root.');
if (process.argv[3] === 'before-checkpoint') {
  const bind = InvestigationStore.prototype.bindUncheckpointedOmegaRun;
  InvestigationStore.prototype.bindUncheckpointedOmegaRun = function (
    id,
    omegaId,
  ) {
    bind.call(this, id, omegaId);
    process.kill(process.pid, 'SIGKILL');
    throw new Error('SIGKILL unexpectedly returned control.');
  };
}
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
