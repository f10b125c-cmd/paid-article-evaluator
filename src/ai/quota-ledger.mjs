import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

const pacific = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' });
export function pacificDay(now) {
  const date = new Date(now);
  if (!Number.isFinite(date.getTime())) throw new Error('INVALID_QUOTA_TIME');
  const parts = Object.fromEntries(pacific.formatToParts(date).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

// 1アプリの試験用。別のアプリによるGoogleプロジェクト利用は把握できない。
// ネットワーク前に予約を確定し、失敗・不明な通信も1リクエストとして保持する。
export function openQuotaLedger(filePath) {
  const db = new DatabaseSync(filePath);
  db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS attempts (id TEXT PRIMARY KEY, project TEXT NOT NULL, model TEXT NOT NULL, at_ms INTEGER NOT NULL, day TEXT NOT NULL, reserved_input INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS attempt_window ON attempts(project, model, at_ms);');
  let closed = false;
  return {
    reserve(config, now) {
      if (closed) return { status: 'blocked', code: 'QUOTA_LEDGER_CLOSED' };
      const at = Date.parse(now), day = pacificDay(now);
      db.exec('BEGIN IMMEDIATE');
      try {
        const last = db.prepare('SELECT MAX(at_ms) AS at FROM attempts WHERE project=?').get(config.projectId);
        let code = last.at !== null && at < last.at ? 'QUOTA_CLOCK_BACKWARDS' : null;
        const minute = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(reserved_input),0) AS tokens FROM attempts WHERE project=? AND model=? AND at_ms>?').get(config.projectId, config.model, at - 60_000);
        const daily = db.prepare('SELECT COUNT(*) AS n FROM attempts WHERE project=? AND day=?').get(config.projectId, day);
        if (!code && daily.n >= config.appRequestsPerDay) code = 'APP_DAILY_LIMIT';
        if (!code && minute.n >= Math.min(config.appRequestsPerMinute, config.projectRpm)) code = 'APP_MINUTE_LIMIT';
        if (!code && minute.tokens + config.maxInputTokensPerRequest > config.projectInputTpm) code = 'PROJECT_INPUT_TPM_LIMIT';
        if (code) { db.exec('ROLLBACK'); return { status: 'blocked', code }; }
        const id = randomUUID();
        db.prepare('INSERT INTO attempts VALUES (?, ?, ?, ?, ?, ?)').run(id, config.projectId, config.model, at, day, config.maxInputTokensPerRequest);
        db.exec('COMMIT');
        return { status: 'reserved', id, dailyAttempts: daily.n + 1, pacificDay: day };
      } catch { db.exec('ROLLBACK'); return { status: 'blocked', code: 'QUOTA_LEDGER_ERROR' }; }
    },
    close() { if (!closed) { db.close(); closed = true; } },
  };
}
