import { openSync, closeSync, writeFileSync, readFileSync, unlinkSync, chmodSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

// Serialize the read-dead-PID/unlink/recreate sequence as well as normal lock
// acquisition. A bare read-then-unlink permits two recoverers to unlink the
// successor's new lock. SQLite releases this short mutex on process death.
function withMutex(path, action, mutexDir = dirname(path)) {
  mkdirSync(mutexDir, { recursive: true, mode: 0o700 });
  const dbPath = join(mutexDir, '.file-lock-mutex.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    chmodSync(dbPath, 0o600);
    db.exec('PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS mutex(id INTEGER PRIMARY KEY); BEGIN IMMEDIATE;');
    try { const result = action(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  } finally { db.close(); }
}

// Recover only a lock whose recorded process no longer exists. A running process,
// an unreadable lock, or a reused PID remains busy instead of being guessed dead.
export async function acquireFileLock(path, busyCode, { mutexDir } = {}) {
  return withMutex(path, () => {
    const token = randomUUID(), value = JSON.stringify({ pid: process.pid, token });
    const create = () => {
      const fd = openSync(path, 'wx', 0o600);
      try { writeFileSync(fd, value); } finally { closeSync(fd); }
    };
    try {
      create();
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let text, pid;
      try { text = readFileSync(path, 'utf8'); pid = /^\d+$/.test(text) ? Number(text) : JSON.parse(text).pid; }
      catch { throw new Error(busyCode); }
      if (!Number.isSafeInteger(pid) || pid < 1) throw new Error(busyCode);
      try { process.kill(pid, 0); throw new Error(busyCode); }
      catch (error) { if (error.code !== 'ESRCH') throw new Error(busyCode); }
      // Verify the same lock is still present before recovering it.
      if (readFileSync(path, 'utf8') !== text) throw new Error(busyCode);
      unlinkSync(path); create();
    }
    return { close: async ({ preserve = false } = {}) => withMutex(path, () => {
      try { if (!preserve && readFileSync(path, 'utf8') === value) unlinkSync(path); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }, mutexDir) };
  }, mutexDir);
}
