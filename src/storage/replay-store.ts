import type { DatabaseSync } from 'node:sqlite';
import type { ReplayRun } from '../runner/replay-target.js';

export class ReplayStore {
  constructor(private readonly database: DatabaseSync) {
    database.exec(`CREATE TABLE IF NOT EXISTS historical_replay_runs (
      replay_id TEXT NOT NULL,
      target TEXT NOT NULL,
      version TEXT NOT NULL,
      tz TEXT NOT NULL,
      repeat INTEGER NOT NULL,
      evidence TEXT NOT NULL,
      PRIMARY KEY (replay_id, version, tz, repeat)
    ) STRICT;`);
  }

  save(id: string, target: string, run: ReplayRun): void {
    this.database
      .prepare(
        `INSERT INTO historical_replay_runs
      (replay_id, target, version, tz, repeat, evidence) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, target, run.version, run.tz, run.repeat, JSON.stringify(run));
  }
}
