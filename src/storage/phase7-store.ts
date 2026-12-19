import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { InvestigatorAttempt } from '../agents/investigator.js';
import type {
  Condition,
  Verdict,
  VerifierRun,
} from '../agents/verifier-verdict.js';
import type { BudgetUsage, RunLimits } from '../config/run-budget.js';

const runRow = z.object({
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
  sourceReplay: z.string().nullable(),
  calls: z.number(),
  inputTokens: z.number(),
  wallMs: z.number(),
});
const callUsage = z.object({ calls: z.number(), inputTokens: z.number() });

export class Phase7Store {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS phase7_runs (
      id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, finished_at INTEGER, source_replay TEXT,
      max_calls INTEGER NOT NULL, max_input_tokens INTEGER NOT NULL, max_wall_ms INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS phase7_agent_calls (
      id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, agent TEXT NOT NULL,
      started_at INTEGER NOT NULL, input_tokens INTEGER, evidence TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS phase7_agent_calls_by_run ON phase7_agent_calls (run_id);
    CREATE TABLE IF NOT EXISTS phase7_verifier_conditions (
      execution_id TEXT NOT NULL, run_id TEXT NOT NULL, iteration INTEGER NOT NULL, condition TEXT NOT NULL,
      evidence TEXT NOT NULL, PRIMARY KEY (execution_id, condition)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS phase7_verdicts (
      execution_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, iteration INTEGER NOT NULL, status TEXT NOT NULL,
      reason TEXT NOT NULL
    ) STRICT;`);
  }

  start(id: string, now: number, limits: RunLimits, sourceReplay?: string) {
    this.db
      .prepare(
        `INSERT INTO phase7_runs (id, started_at, source_replay, max_calls, max_input_tokens, max_wall_ms)
      VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        now,
        sourceReplay ?? null,
        limits.calls,
        limits.inputTokens,
        limits.wallMs,
      );
  }

  run(id: string) {
    return runRow.parse(
      this.db
        .prepare(
          `SELECT started_at AS startedAt, finished_at AS finishedAt, source_replay AS sourceReplay,
      max_calls AS calls, max_input_tokens AS inputTokens, max_wall_ms AS wallMs FROM phase7_runs WHERE id = ?`,
        )
        .get(id),
    );
  }

  finish(id: string, now: number) {
    this.db
      .prepare(
        'UPDATE phase7_runs SET finished_at = COALESCE(finished_at, ?) WHERE id = ?',
      )
      .run(now, id);
  }

  reserve(id: string, agent: string, now: number) {
    return this.db
      .prepare(
        'INSERT INTO phase7_agent_calls (run_id, agent, started_at) VALUES (?, ?, ?)',
      )
      .run(id, agent, now).lastInsertRowid;
  }

  record(call: number | bigint, attempt: InvestigatorAttempt) {
    this.db
      .prepare(
        'UPDATE phase7_agent_calls SET input_tokens = ?, evidence = ? WHERE id = ?',
      )
      .run(attempt.inputTokens, JSON.stringify(attempt), call);
  }

  usage(id: string, now: number): BudgetUsage {
    const { startedAt, finishedAt, calls, inputTokens, wallMs } = this.run(id);
    const used = callUsage.parse(
      this.db
        .prepare(
          `SELECT COUNT(*) AS calls, COALESCE(SUM(input_tokens), 0) AS inputTokens
      FROM phase7_agent_calls WHERE run_id = ?`,
        )
        .get(id),
    );
    return {
      ...used,
      wallMs: Math.max(0, (finishedAt ?? now) - startedAt),
      limits: { calls, inputTokens, wallMs },
    };
  }

  condition(
    id: string,
    execution: string,
    iteration: number,
    condition: Condition,
    runs: readonly VerifierRun[],
  ) {
    this.db
      .prepare(
        `INSERT INTO phase7_verifier_conditions (run_id, execution_id, iteration, condition, evidence)
      VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, execution, iteration, condition, JSON.stringify(runs));
  }

  verdict(id: string, execution: string, iteration: number, verdict: Verdict) {
    this.db
      .prepare(
        `INSERT INTO phase7_verdicts (run_id, execution_id, iteration, status, reason)
      VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, execution, iteration, verdict.status, verdict.reason);
  }
}
