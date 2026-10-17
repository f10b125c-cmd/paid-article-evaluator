CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY NOT NULL,
  article_url TEXT NOT NULL UNIQUE,
  site TEXT NOT NULL,
  evaluated_at TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  report_json TEXT NOT NULL,
  evaluation_md TEXT NOT NULL,
  writing_note_md TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reports_by_date ON reports(evaluated_at DESC);
CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);
