import { DatabaseSync } from 'node:sqlite';
import type { JsonObject } from '@future-agi/omega-core';

export interface InvestigationIdentity {
  runId: string;
  revision: string;
  fingerprint: string;
  workflowVersion: string;
  startedAt: string;
}

export class InvestigationStore {
  constructor(private readonly database: DatabaseSync) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS investigations (
        runId TEXT PRIMARY KEY NOT NULL,
        revision TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        workflowVersion TEXT NOT NULL,
        startedAt TEXT NOT NULL,
        omegaRunId TEXT UNIQUE,
        report TEXT
      ) STRICT;
    `);
  }

  start(identity: InvestigationIdentity): void {
    this.database
      .prepare('INSERT INTO investigations VALUES (?, ?, ?, ?, ?, NULL, NULL)')
      .run(
        identity.runId,
        identity.revision,
        identity.fingerprint,
        identity.workflowVersion,
        identity.startedAt,
      );
  }

  // Only called with the execution lock held and no durable checkpoint.
  bindUncheckpointedOmegaRun(runId: string, omegaRunId: string): void {
    this.database
      .prepare(
        'UPDATE investigations SET omegaRunId = ? WHERE runId = ? AND report IS NULL',
      )
      .run(omegaRunId, runId);
  }

  get(id: string) {
    const row = this.database
      .prepare('SELECT * FROM investigations WHERE runId = ? OR omegaRunId = ?')
      .get(id, id);
    if (!row) return undefined;
    return {
      runId: String(row.runId),
      revision: String(row.revision),
      fingerprint: String(row.fingerprint),
      workflowVersion: String(row.workflowVersion),
      startedAt: String(row.startedAt),
      omegaRunId: typeof row.omegaRunId === 'string' ? row.omegaRunId : null,
      report:
        typeof row.report === 'string'
          ? (JSON.parse(row.report) as JsonObject)
          : null,
    };
  }

  complete(runId: string, report: JsonObject): JsonObject {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const record = this.get(runId);
      if (!record?.omegaRunId) throw new Error('Missing Omega run identity.');
      if (record.report) {
        this.database.exec('COMMIT');
        return record.report;
      }
      // Use the stable investigation ID as the experiment ID as well.
      this.database
        .prepare(
          'INSERT INTO experiments (id, name, created_at) VALUES (?, ?, ?)',
        )
        .run(runId, 'Repository coverage investigation', record.startedAt);
      const completed = {
        ...report,
        workflowRunId: record.omegaRunId,
        experimentId: runId,
      };
      this.database
        .prepare('UPDATE investigations SET report = ? WHERE runId = ?')
        .run(JSON.stringify(completed), runId);
      this.database.exec('COMMIT');
      return completed;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }
}
