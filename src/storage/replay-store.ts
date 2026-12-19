import type { DatabaseSync } from 'node:sqlite';
import type { InvestigatorAttempt } from '../agents/investigator.js';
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
    ) STRICT;
    CREATE TABLE IF NOT EXISTS replay_investigator_attempts (
      replay_id TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      prompt_version TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      session_id TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      raw_final_text TEXT,
      failure TEXT
    ) STRICT;`);
  }

  recordInvestigatorAttempt(id: string, attempt: InvestigatorAttempt): void {
    this.database
      .prepare(
        `INSERT INTO replay_investigator_attempts
      (replay_id, attempt, prompt_version, duration_ms, session_id, input_tokens, output_tokens, raw_final_text, failure)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        attempt.attempt,
        attempt.promptVersion,
        attempt.durationMs,
        attempt.sessionId,
        attempt.inputTokens,
        attempt.outputTokens,
        attempt.rawFinalText,
        attempt.failure,
      );
  }

  save(id: string, target: string, run: ReplayRun): void {
    this.database
      .prepare(
        `INSERT INTO historical_replay_runs
      (replay_id, target, version, tz, repeat, evidence) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(replay_id, version, tz, repeat) DO UPDATE SET evidence=excluded.evidence`,
      )
      .run(id, target, run.version, run.tz, run.repeat, JSON.stringify(run));
  }
}
