const nightRunsColumns = `
  id TEXT PRIMARY KEY, config_hash TEXT NOT NULL, config TEXT NOT NULL,
  started_at INTEGER NOT NULL, finished_at INTEGER, status TEXT NOT NULL CHECK(status IN ('running','completed','aborted','systemic_failure','disk_low')),
  zones TEXT, restarts INTEGER NOT NULL DEFAULT 0,
  calls INTEGER NOT NULL DEFAULT 0, tokens INTEGER NOT NULL DEFAULT 0, unknown INTEGER NOT NULL DEFAULT 0,
  planner_at INTEGER, planner_jobs INTEGER NOT NULL DEFAULT 0, budget_stop TEXT
`;

// SQLite cannot widen a CHECK constraint in place. Run with foreign keys disabled
// outside the transaction so the child tables keep their references to night_runs.
export const nightStatusMigration = `
CREATE TABLE night_runs_next (${nightRunsColumns}) STRICT;
INSERT INTO night_runs_next SELECT * FROM night_runs;
DROP TABLE night_runs;
ALTER TABLE night_runs_next RENAME TO night_runs;
`;

const nightJobsColumns = `
  id INTEGER PRIMARY KEY, night_id TEXT NOT NULL REFERENCES night_runs(id),
  stage TEXT NOT NULL CHECK(stage IN ('A','B')), target TEXT NOT NULL,
  version TEXT NOT NULL, tag TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('targeted','suite')), environment TEXT NOT NULL,
  repeat INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('queued','running','done','failed','quarantined','interrupted','not_run')),
  priority INTEGER, attempts INTEGER NOT NULL DEFAULT 0, faults INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER, finished_at INTEGER, result_path TEXT, outcome TEXT, outcome_summary TEXT,
  UNIQUE(night_id, stage, version, environment, repeat)
`;

export const nightJobMigration = `
CREATE TABLE night_jobs_next (${nightJobsColumns}) STRICT;
INSERT INTO night_jobs_next SELECT * FROM night_jobs;
DROP TABLE night_jobs;
ALTER TABLE night_jobs_next RENAME TO night_jobs;
`;

export const nightMigration = `
CREATE TABLE IF NOT EXISTS night_runs (${nightRunsColumns}) STRICT;
CREATE TABLE IF NOT EXISTS night_jobs (${nightJobsColumns}) STRICT;
CREATE INDEX IF NOT EXISTS night_job_queue ON night_jobs(night_id, status, priority, id);
CREATE INDEX IF NOT EXISTS night_job_stage ON night_jobs(night_id, stage, status);
CREATE TABLE IF NOT EXISTS night_events (
  seq INTEGER PRIMARY KEY, night_id TEXT NOT NULL REFERENCES night_runs(id),
  at INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS night_event_order ON night_events(night_id, seq);
`;
