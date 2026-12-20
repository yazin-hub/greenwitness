export const nightMigration = `
CREATE TABLE IF NOT EXISTS night_runs (
  id TEXT PRIMARY KEY, config_hash TEXT NOT NULL, config TEXT NOT NULL,
  started_at INTEGER NOT NULL, finished_at INTEGER, status TEXT NOT NULL CHECK(status IN ('running','completed','aborted')),
  zones TEXT, restarts INTEGER NOT NULL DEFAULT 0,
  calls INTEGER NOT NULL DEFAULT 0, tokens INTEGER NOT NULL DEFAULT 0, unknown INTEGER NOT NULL DEFAULT 0,
  planner_at INTEGER, planner_jobs INTEGER NOT NULL DEFAULT 0, budget_stop TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS night_jobs (
  id INTEGER PRIMARY KEY, night_id TEXT NOT NULL REFERENCES night_runs(id),
  stage TEXT NOT NULL CHECK(stage IN ('A','B')), target TEXT NOT NULL,
  version TEXT NOT NULL CHECK(version IN ('buggy','fixed')), tag TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('targeted','suite')), environment TEXT NOT NULL,
  repeat INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('queued','running','done','failed','quarantined','interrupted')),
  priority INTEGER, attempts INTEGER NOT NULL DEFAULT 0, faults INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER, finished_at INTEGER, result_path TEXT, outcome TEXT, outcome_summary TEXT,
  UNIQUE(night_id, stage, version, environment, repeat)
) STRICT;
CREATE INDEX IF NOT EXISTS night_job_queue ON night_jobs(night_id, status, priority, id);
CREATE INDEX IF NOT EXISTS night_job_stage ON night_jobs(night_id, stage, status);
CREATE TABLE IF NOT EXISTS night_events (
  seq INTEGER PRIMARY KEY, night_id TEXT NOT NULL REFERENCES night_runs(id),
  at INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS night_event_order ON night_events(night_id, seq);
`;
