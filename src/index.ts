import { ConfigurationError, loadEnvironment } from './config/environment.js';
import { ExperimentStore } from './storage/experiment-store.js';

try {
  const { databasePath } = loadEnvironment();
  const store = new ExperimentStore(databasePath);
  store.close();
  console.log('GreenWitness — Your tests passed. What did they miss?');
  console.log(
    'Phase 1 ready: local experiment storage initialized. No agents started.',
  );
} catch (error) {
  const message =
    error instanceof ConfigurationError
      ? error.message
      : 'Could not initialize local experiment storage. Check GREENWITNESS_DB_PATH and permissions.';
  console.error(`GreenWitness: ${message}`);
  process.exitCode = 1;
}
