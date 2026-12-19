import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { InvestigationStore } from './investigation-store.js';
import { ReplayStore } from './replay-store.js';
import { Phase7Store } from './phase7-store.js';
import {
  experimentSchema,
  type Experiment,
} from '../experiments/experiment.js';

export class ExperimentStore {
  private readonly database: DatabaseSync;

  constructor(databasePath: string) {
    const filename = resolve(databasePath);
    mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    this.database = new DatabaseSync(filename);
    try {
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS experiments (
          id TEXT PRIMARY KEY NOT NULL,
          name TEXT NOT NULL,
          created_at TEXT NOT NULL
        ) STRICT;
      `);
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  create(name: string): Experiment {
    const experiment = {
      id: randomUUID(),
      name,
      createdAt: new Date().toISOString(),
    };
    this.database
      .prepare(
        'INSERT INTO experiments (id, name, created_at) VALUES (?, ?, ?)',
      )
      .run(experiment.id, experiment.name, experiment.createdAt);
    return experiment;
  }

  findById(id: string): Experiment | undefined {
    const row = this.database
      .prepare(
        'SELECT id, name, created_at AS createdAt FROM experiments WHERE id = ?',
      )
      .get(id);
    return row === undefined ? undefined : experimentSchema.parse(row);
  }

  investigations(): InvestigationStore {
    return new InvestigationStore(this.database);
  }

  replays(): ReplayStore {
    return new ReplayStore(this.database);
  }

  phase7(): Phase7Store {
    return new Phase7Store(this.database);
  }

  close(): void {
    this.database.close();
  }
}
