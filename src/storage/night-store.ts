import { DatabaseSync } from 'node:sqlite';
import { configHash, type NightConfig } from '../night/config.js';
import type { Environment, JobSpec, Outcome, Stage } from '../night/logic.js';
import { replayTarget } from '../runner/replay-target.js';
import type { PairEvidence } from '../night/workload.js';
import {
  nightJobMigration,
  nightMigration,
  nightStatusMigration,
} from './night-migration.js';

export type QueueScope = { stage: Stage; version: string; nodeImage: string };
const scopeClause = `AND (? IS NULL OR (stage=? AND version=? AND json_extract(environment,'$.nodeImage')=?))`;
const scopeArgs = (scope?: QueueScope) => [
  scope?.stage ?? null,
  scope?.stage ?? null,
  scope?.version ?? null,
  scope?.nodeImage ?? null,
];
export const estimatedPlannerTokens = 100_000;

export type JobStatus =
  | 'queued'
  | 'running'
  | 'done'
  | 'failed'
  | 'quarantined'
  | 'interrupted'
  | 'not_run';
type NightStatus =
  'running' | 'completed' | 'aborted' | 'systemic_failure' | 'disk_low';
export type SystemicPause = {
  number: number;
  delayMs: number;
  until: number;
  reason: string;
};
export type NightJob = JobSpec & {
  id: number;
  target: string;
  tag: string;
  kind: 'targeted' | 'suite';
  status: JobStatus;
  attempts: number;
  result_path: string | null;
  outcome: Outcome['status'] | null;
};
type JobRow = Omit<NightJob, 'environment'> & { environment: string };
type NightRow = {
  id: string;
  config_hash: string;
  config: string;
  started_at: number;
  finished_at: number | null;
  status: NightStatus;
  zones: string | null;
  restarts: number;
  calls: number;
  tokens: number;
  unknown: number;
  planner_at: number | null;
  budget_stop: string | null;
};
const asJob = (row: JobRow): NightJob => ({
  ...row,
  environment: JSON.parse(row.environment) as Environment,
});

export class NightStore {
  readonly db: DatabaseSync;
  constructor(
    path: string,
    readonly now = Date.now,
  ) {
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF;');
    this.transaction(() => {
      const schema = this.db
        .prepare("SELECT sql FROM sqlite_schema WHERE name='night_runs'")
        .get();
      if (schema && !String(schema.sql).includes("'systemic_failure'"))
        this.db.exec(nightStatusMigration);
      const jobs = this.db
        .prepare("SELECT sql FROM sqlite_schema WHERE name='night_jobs'")
        .get();
      if (jobs && !String(jobs.sql).includes("'not_run'"))
        this.db.exec(nightJobMigration);
      this.db.exec(nightMigration);
    });
    this.db.exec('PRAGMA foreign_keys = ON;');
  }
  close() {
    this.db.close();
  }
  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  create(id: string, config: NightConfig) {
    this.db
      .prepare(
        `INSERT INTO night_runs (id,config_hash,config,started_at,status) VALUES (?,?,?,?,'running')`,
      )
      .run(id, configHash(config), JSON.stringify(config), this.now());
  }
  night(id: string) {
    const row = this.db
      .prepare('SELECT * FROM night_runs WHERE id=?')
      .get(id) as NightRow | undefined;
    if (!row) throw new Error('Night not found.');
    return row;
  }
  event(id: string, kind: string, data: object) {
    this.db
      .prepare(
        'INSERT INTO night_events(night_id,at,kind,data) VALUES(?,?,?,?)',
      )
      .run(id, this.now(), kind, JSON.stringify(data));
  }
  *events(id: string) {
    for (const row of this.db
      .prepare(
        'SELECT seq,at,kind,data FROM night_events WHERE night_id=? ORDER BY seq',
      )
      .iterate(id)) {
      yield {
        seq: row.seq,
        at: new Date(Number(row.at)).toISOString(),
        kind: row.kind,
        data: JSON.parse(String(row.data)) as unknown,
      };
    }
  }
  private add(id: string, spec: JobSpec) {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO night_jobs(night_id,stage,target,version,tag,kind,environment,repeat,status)
      VALUES (?,?,?,?,?,?,?,?,'queued')`,
      )
      .run(
        id,
        spec.stage,
        replayTarget.id,
        spec.version,
        spec.version === 'buggy' || spec.version === 'fixed'
          ? replayTarget.versions[spec.version].tag
          : spec.version,
        spec.stage === 'A' ? 'targeted' : 'suite',
        JSON.stringify(spec.environment),
        spec.repeat,
      );
  }
  seed(id: string, stage: Stage, jobs: JobSpec[], zones?: string[]) {
    this.transaction(() => {
      if (this.hasStage(id, stage)) return;
      if (zones)
        this.db
          .prepare('UPDATE night_runs SET zones=? WHERE id=?')
          .run(JSON.stringify(zones), id);
      for (const job of jobs) this.add(id, job);
      this.event(id, 'stage_queued', { stage, jobs: jobs.length });
    });
  }
  hasStage(id: string, stage: Stage) {
    return !!this.db
      .prepare('SELECT 1 FROM night_jobs WHERE night_id=? AND stage=? LIMIT 1')
      .get(id, stage);
  }
  seedPlan(
    id: string,
    pairs: PairEvidence[],
    jobs: JobSpec[],
    zones: string[],
  ) {
    this.transaction(() => {
      this.db
        .prepare('UPDATE night_runs SET zones=? WHERE id=?')
        .run(JSON.stringify(zones), id);
      for (const job of jobs) this.add(id, job);
      this.event(id, 'workload_planned', {
        zones: zones.length,
        jobs: jobs.length,
        pairs,
      });
    });
  }
  pairs(id: string): PairEvidence[] | undefined {
    const rows = this.db
      .prepare(
        `SELECT kind,data FROM night_events WHERE night_id=? AND kind IN ('workload_planned','pair_preflight') ORDER BY seq`,
      )
      .all(id);
    let pairs: PairEvidence[] | undefined;
    for (const row of rows) {
      if (row.kind === 'workload_planned')
        pairs = (JSON.parse(String(row.data)) as { pairs: PairEvidence[] })
          .pairs;
      else {
        const pair = JSON.parse(String(row.data)) as PairEvidence;
        pairs = pairs?.map((item) =>
          item.version === pair.version && item.node === pair.node
            ? pair
            : item,
        );
      }
    }
    return pairs;
  }
  pairResult(id: string, pair: PairEvidence) {
    this.transaction(() => {
      if (pair.status === 'unsupported' && pair.nodeImage) {
        this.db
          .prepare(
            `UPDATE night_jobs SET status='not_run' WHERE night_id=? AND version=? AND json_extract(environment,'$.nodeImage')=? AND status='queued'`,
          )
          .run(id, pair.version, pair.nodeImage);
      }
      this.event(id, 'pair_preflight', pair);
    });
  }
  queued(id: string, scope?: QueueScope) {
    return (
      this.db
        .prepare(
          `SELECT * FROM night_jobs WHERE night_id=? AND status='queued' ${scopeClause} ORDER BY priority IS NULL, priority, id`,
        )
        .all(id, ...scopeArgs(scope)) as JobRow[]
    ).map(asJob);
  }
  hasQueued(id: string, scope: QueueScope) {
    return !!this.db
      .prepare(
        `SELECT 1 FROM night_jobs WHERE night_id=? AND status='queued' ${scopeClause} LIMIT 1`,
      )
      .get(id, ...scopeArgs(scope));
  }
  claim(id: string, scope?: QueueScope) {
    return this.transaction(() => {
      const row = this.db
        .prepare(
          `UPDATE night_jobs SET status='running',attempts=attempts+1,started_at=?,finished_at=NULL
        WHERE id=(SELECT id FROM night_jobs WHERE night_id=? AND status='queued' ${scopeClause} ORDER BY priority IS NULL, priority, id LIMIT 1) RETURNING *`,
        )
        .get(this.now(), id, ...scopeArgs(scope)) as JobRow | undefined;
      if (!row) return;
      this.event(id, 'job_start', { job: row.id, attempt: row.attempts });
      return asJob(row);
    });
  }
  finish(
    id: string,
    job: NightJob,
    result: Outcome,
    resultPath: string,
    signature?: string,
  ) {
    const outcome = result.status;
    const summary = JSON.stringify({
      status: outcome,
      passedFiles: result.files.filter((file) => file.status === 'pass').length,
      failedFiles: result.files.filter((file) => file.status === 'fail').length,
    });
    return this.transaction(() => {
      const fault = outcome === 'inconclusive';
      const row = this.db
        .prepare(
          `UPDATE night_jobs SET status=?,faults=faults+?,finished_at=?,result_path=?,outcome=?,outcome_summary=?
        WHERE night_id=? AND id=? AND status='running' AND attempts=? RETURNING faults`,
        )
        .get(
          fault ? 'failed' : 'done',
          Number(fault),
          this.now(),
          resultPath,
          outcome,
          summary,
          id,
          job.id,
          job.attempts,
        );
      if (!row) throw new Error('Stale night job completion.');
      this.event(id, 'job_end', {
        job: job.id,
        attempt: job.attempts,
        status: fault ? 'failed' : 'done',
        outcome,
        resultPath,
        signature,
      });
      const pause =
        signature && this.systemicPause(id, signature, result.diagnostics[0]);
      if (pause) return pause;
      if (fault) {
        const status = Number(row.faults) === 1 ? 'queued' : 'quarantined';
        this.db
          .prepare('UPDATE night_jobs SET status=? WHERE id=?')
          .run(status, job.id);
        this.event(id, status === 'queued' ? 'job_retry' : 'quarantine', {
          job: job.id,
          attempt: job.attempts,
        });
      } else if (job.repeat === 0 && outcome === 'fail') {
        this.add(id, { ...job, repeat: 1 });
        this.add(id, { ...job, repeat: 2 });
        this.event(id, 'confirmation_repeats_queued', {
          job: job.id,
          count: 2,
        });
      }
    });
  }
  private systemicPause(
    id: string,
    signature: string,
    diagnostic: string | undefined,
  ) {
    const recent = this.db
      .prepare(
        `SELECT data FROM night_events WHERE night_id=?
      AND kind IN ('job_end','systemic_pause') ORDER BY seq DESC LIMIT 5`,
      )
      .all(id)
      .map(
        (row) =>
          JSON.parse(String(row.data)) as { signature?: string; job: number },
      );
    if (
      recent.length !== 5 ||
      recent.some((row) => row.signature !== signature)
    )
      return;

    const previous = this.db
      .prepare(
        `SELECT count(*) n FROM night_events WHERE night_id=?
      AND kind='systemic_pause' AND seq > coalesce((SELECT max(seq) FROM night_events
        WHERE night_id=? AND kind='job_end' AND json_extract(data,'$.outcome') IN ('pass','fail')),0)`,
      )
      .get(id, id);
    const number = Number(previous?.n) + 1;
    const delayMs = Math.min(20, 5 * 2 ** (number - 1)) * 60_000;
    const reason = `Five consecutive jobs had the same infrastructure failure: ${diagnostic ?? 'no diagnostic'}`;
    const pause = { number, delayMs, until: this.now() + delayMs, reason };
    // Some of the five executions can be retries of the same job. Refund each
    // execution once, including those already marked quarantined.
    const refund = this.db
      .prepare(`UPDATE night_jobs SET status='queued', attempts=attempts-1,
      faults=faults-1, started_at=NULL, finished_at=NULL, result_path=NULL, outcome=NULL,
      outcome_summary=NULL WHERE night_id=? AND id=?`);
    for (const { job } of recent) refund.run(id, job);
    this.event(id, 'systemic_pause', {
      ...pause,
      diagnosticSignature: signature,
      jobs: recent.map(({ job }) => job),
    });
    return pause;
  }
  pendingSystemicPause(id: string) {
    const row = this.db
      .prepare(
        `SELECT kind,data FROM night_events WHERE night_id=?
      AND kind IN ('systemic_pause','job_start') ORDER BY seq DESC LIMIT 1`,
      )
      .get(id);
    return row?.kind === 'systemic_pause'
      ? (JSON.parse(String(row.data)) as SystemicPause)
      : undefined;
  }
  running(id: string) {
    return (
      this.db
        .prepare(
          `SELECT * FROM night_jobs WHERE night_id=? AND status='running'`,
        )
        .all(id) as JobRow[]
    ).map(asJob);
  }
  restart(id: string, reason: string, maximum: number) {
    return this.transaction(() => {
      const night = this.night(id);
      if (night.status !== 'running') return false;
      const allowed = night.restarts < maximum;
      for (const job of this.running(id)) {
        this.db
          .prepare(
            `UPDATE night_jobs SET status='interrupted',finished_at=?,outcome=NULL,result_path=NULL,outcome_summary=NULL WHERE id=?`,
          )
          .run(this.now(), job.id);
        this.event(id, 'job_end', {
          job: job.id,
          attempt: job.attempts,
          outcome: 'interrupted',
        });
      }
      this.event(id, 'restart', {
        reason,
        allowed,
        number: night.restarts + 1,
      });
      if (allowed) {
        this.db
          .prepare(
            `UPDATE night_jobs SET status='queued' WHERE night_id=? AND status='interrupted'`,
          )
          .run(id);
        this.db
          .prepare('UPDATE night_runs SET restarts=restarts+1 WHERE id=?')
          .run(id);
      } else {
        this.db
          .prepare(
            `UPDATE night_runs SET status='aborted',finished_at=? WHERE id=?`,
          )
          .run(this.now(), id);
        this.event(id, 'night_end', {
          status: 'aborted',
          reason: 'restart limit reached',
        });
      }
      return allowed;
    });
  }
  counts(id: string) {
    const counts = {
      queued: 0,
      running: 0,
      done: 0,
      failed: 0,
      quarantined: 0,
      interrupted: 0,
      not_run: 0,
    };
    for (const row of this.db
      .prepare(
        'SELECT status,count(*) n FROM night_jobs WHERE night_id=? GROUP BY status',
      )
      .all(id))
      counts[row.status as JobStatus] = Number(row.n);
    return counts;
  }
  failedZones(id: string) {
    return this.db
      .prepare(
        `SELECT DISTINCT json_extract(environment,'$.tz') tz FROM night_jobs WHERE night_id=? AND stage='A' AND outcome='fail' ORDER BY tz`,
      )
      .all(id)
      .map((row) => String(row.tz));
  }
  *evidence(id: string) {
    const rows = this.db
      .prepare('SELECT * FROM night_jobs WHERE night_id=? ORDER BY id')
      .iterate(id);
    for (const row of rows) yield asJob(row as JobRow);
  }
  plannerStart(id: string, phase: string, version: string) {
    this.transaction(() => {
      this.db
        .prepare(
          'UPDATE night_runs SET calls=calls+1,unknown=unknown+1,tokens=tokens+?,planner_at=? WHERE id=?',
        )
        .run(estimatedPlannerTokens, this.now(), id);
      this.event(id, 'planner_start', {
        phase,
        version,
        reservedInputTokens: estimatedPlannerTokens,
      });
    });
  }
  hasEvent(id: string, kind: string) {
    return !!this.db
      .prepare('SELECT 1 FROM night_events WHERE night_id=? AND kind=? LIMIT 1')
      .get(id, kind);
  }
  recent(id: string) {
    return this.db
      .prepare(
        `SELECT id,stage,version,environment,outcome FROM night_jobs WHERE night_id=? AND status IN ('done','quarantined') ORDER BY finished_at DESC,id DESC LIMIT 20`,
      )
      .all(id);
  }
  plannerEnd(
    id: string,
    phase: 'prediction' | 'reorder',
    tokens: number | null,
    decision: object,
    order?: number[],
    reset = false,
    called = true,
  ) {
    this.transaction(() => {
      if (called && tokens !== null)
        this.db
          .prepare(
            'UPDATE night_runs SET tokens=tokens+?,unknown=unknown-1 WHERE id=?',
          )
          .run(tokens - estimatedPlannerTokens, id);
      if (called && tokens === null)
        this.event(id, 'planner_usage_estimated', {
          phase,
          inputTokens: estimatedPlannerTokens,
        });
      if (reset)
        this.db
          .prepare(
            `UPDATE night_jobs SET priority=NULL WHERE night_id=? AND status='queued'`,
          )
          .run(id);
      if (order) {
        const update = this.db.prepare(
          `UPDATE night_jobs SET priority=? WHERE night_id=? AND id=? AND status='queued'`,
        );
        order.forEach((job, rank) => update.run(rank, id, job));
      }
      this.event(
        id,
        phase === 'prediction' ? 'prediction' : 'planner_decision',
        {
          ...decision,
          inputTokens: tokens,
          ...(called && tokens === null
            ? { estimatedInputTokens: estimatedPlannerTokens }
            : {}),
        },
      );
    });
  }
  stopPlanner(id: string, reason: string, reset: boolean) {
    this.transaction(() => {
      if (this.night(id).budget_stop) return;
      this.db
        .prepare('UPDATE night_runs SET budget_stop=? WHERE id=?')
        .run(reason, id);
      if (reset)
        this.db
          .prepare(
            `UPDATE night_jobs SET priority=NULL WHERE night_id=? AND status='queued'`,
          )
          .run(id);
      this.event(id, 'budget', { reason });
    });
  }
  completeBudget(id: string) {
    this.transaction(() => {
      const remaining = this.db
        .prepare(
          `UPDATE night_jobs SET status='not_run', finished_at=? WHERE night_id=? AND status IN ('queued','running','interrupted')`,
        )
        .run(this.now(), id);
      this.db
        .prepare(
          `UPDATE night_runs SET status='completed',finished_at=? WHERE id=?`,
        )
        .run(this.now(), id);
      this.event(id, 'night_end', {
        status: 'completed',
        reason: 'budget_exhausted',
        remaining: remaining.changes,
      });
    });
  }
  completionReason(id: string) {
    const row = this.db
      .prepare(
        `SELECT json_extract(data,'$.reason') reason FROM night_events WHERE night_id=? AND kind='night_end' ORDER BY seq DESC LIMIT 1`,
      )
      .get(id);
    return row?.reason ?? null;
  }
  terminal(
    id: string,
    status: Exclude<NightStatus, 'running'>,
    reason?: string,
  ) {
    this.transaction(() => {
      this.db
        .prepare('UPDATE night_runs SET status=?,finished_at=? WHERE id=?')
        .run(status, this.now(), id);
      this.event(id, 'night_end', { status, reason });
    });
  }
}
