import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { InvestigationStore } from '../src/storage/investigation-store.js';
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

it('rolls back both evidence writes on a failed report update and permits an idempotent retry', () => {
  const directory = mkdtempSync(join(tmpdir(), 'greenwitness-rollback-'));
  const path = join(directory, 'evidence.sqlite');
  const experiments = new ExperimentStore(path);
  const db = new DatabaseSync(path);
  try {
    const store = new InvestigationStore(db);
    const identity = {
      runId: 'stable-id',
      revision: 'revision',
      fingerprint: 'fingerprint',
      workflowVersion: 'v1',
      startedAt: '2026-12-18T00:00:00.000Z',
    };
    store.start(identity);
    expect(() => store.complete(identity.runId, {})).toThrow(
      'Missing Omega run identity',
    );
    store.bindUncheckpointedOmegaRun(identity.runId, 'omega-id');
    db.exec(`CREATE TRIGGER reject_report BEFORE UPDATE OF report ON investigations
             BEGIN SELECT RAISE(ABORT, 'fixture report failure'); END;`);
    expect(() =>
      store.complete(identity.runId, { outcome: 'complete' }),
    ).toThrow('fixture report failure');
    expect(experiments.findById(identity.runId)).toBeUndefined();
    expect(store.get('omega-id')?.report).toBeNull();
    db.exec('DROP TRIGGER reject_report');
    const report = store.complete(identity.runId, { outcome: 'complete' });
    expect(report).toEqual({
      outcome: 'complete',
      experimentId: 'stable-id',
      workflowRunId: 'omega-id',
    });
    expect(experiments.findById(identity.runId)?.id).toBe(identity.runId);
    store.bindUncheckpointedOmegaRun(identity.runId, 'other-id');
    expect(store.get('other-id')).toBeUndefined();
    expect(store.complete(identity.runId, { outcome: 'ignored' })).toEqual(
      report,
    );
  } finally {
    db.close();
    experiments.close();
    rmSync(directory, { force: true, recursive: true });
  }
});
