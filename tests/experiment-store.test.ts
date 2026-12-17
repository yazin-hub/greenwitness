import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ExperimentStore } from '../src/storage/experiment-store.js';

it('stores a literal experiment name and reads it back after reopening SQLite', () => {
  const directory = mkdtempSync(join(tmpdir(), 'greenwitness-'));
  const databasePath = join(directory, 'state', 'experiments.sqlite');
  try {
    const store = new ExperimentStore(databasePath);
    const experiment = (() => {
      try {
        return store.create("developer's passing tests");
      } finally {
        store.close();
      }
    })();

    const reopened = new ExperimentStore(databasePath);
    try {
      expect(reopened.findById(experiment.id)).toEqual(experiment);
      expect(reopened.findById('unknown-id')).toBeUndefined();
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});
