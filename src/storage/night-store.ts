import { DatabaseSync } from 'node:sqlite';
import { configHash, type NightConfig } from '../night/config.js';
import type { Environment, JobSpec, Outcome, Stage } from '../night/logic.js';
import { replayTarget } from '../runner/replay-target.js';
import { nightMigration } from './night-migration.js';

export type JobStatus =
  'queued' | 'running' | 'done' | 'failed' | 'quarantined' | 'interrupted';
type NightStatus = 'running' | 'completed' | 'aborted';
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
  planner_jobs: number;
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
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.transaction(() => this.db.exec(nightMigration));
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
        replayTarget.versions[spec.version].tag,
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
  queued(id: string) {
    return (
      this.db
        .prepare(
          `SELECT * FROM night_jobs WHERE night_id=? AND status='queued' ORDER BY priority IS NULL, priority, id`,
        )
        .all(id) as JobRow[]
    ).map(asJob);
  }
  claim(id: string) {
    return this.transaction(() => {
      const row = this.db
        .prepare(
          `UPDATE night_jobs SET status='running',attempts=attempts+1,started_at=?,finished_at=NULL
        WHERE id=(SELECT id FROM night_jobs WHERE night_id=? AND status='queued' ORDER BY priority IS NULL, priority, id LIMIT 1) RETURNING *`,
        )
        .get(this.now(), id) as JobRow | undefined;
      if (!row) return;
      this.event(id, 'job_start', { job: row.id, attempt: row.attempts });
      return asJob(row);
    });
  }
  finish(id: string, job: NightJob, result: Outcome, resultPath: string) {
    const outcome = result.status;
    const summary = JSON.stringify({
      status: outcome,
      passedFiles: result.files.filter((file) => file.status === 'pass').length,
      failedFiles: result.files.filter((file) => file.status === 'fail').length,
    });
    this.transaction(() => {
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
      });
      if (fault) {
        const status = Number(row.faults) === 1 ? 'queued' : 'quarantined';
        this.db
          .prepare('UPDATE night_jobs SET status=? WHERE id=?')
          .run(status, job.id);
        this.event(id, status === 'queued' ? 'job_retry' : 'quarantine', {
          job: job.id,
          attempt: job.attempts,
        });
      } else if (job.stage === 'A' && job.repeat === 0 && outcome === 'fail') {
        this.add(id, { ...job, repeat: 1 });
        this.add(id, { ...job, repeat: 2 });
        this.event(id, 'confirmation_repeats_queued', {
          job: job.id,
          count: 2,
        });
      }
    });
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
  plannerStart(id: string, phase: string, version: string, jobs: number) {
    this.transaction(() => {
      this.db
        .prepare(
          'UPDATE night_runs SET calls=calls+1,unknown=unknown+1,planner_at=?,planner_jobs=? WHERE id=?',
        )
        .run(this.now(), jobs, id);
      this.event(id, 'planner_start', { phase, version });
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
  ) {
    this.transaction(() => {
      if (tokens !== null)
        this.db
          .prepare(
            'UPDATE night_runs SET tokens=tokens+?,unknown=unknown-1 WHERE id=?',
          )
          .run(tokens, id);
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
        { ...decision, inputTokens: tokens },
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
