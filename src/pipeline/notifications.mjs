import { DatabaseSync } from 'node:sqlite';
import { mkdir, chmod, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const sha = value => createHash('sha256').update(value).digest('hex');
const view = row => ({ id: row.id, kind: row.kind, createdAt: row.created_at, status: row.status,
  body: row.body, bodySha: row.body_sha, claimId: row.claim_id, claimedAt: row.claimed_at, sentAt: row.sent_at });

export async function ensurePrivateDatabaseFile(path, { statFile = stat, chmodFile = chmod } = {}) {
  const metadata = await statFile(path);
  if ((metadata.mode & 0o777) !== 0o600) await chmodFile(path, 0o600);
}

async function withStore(cwd, action) {
  const dir = join(cwd, '.codex-runtime/pipeline');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const dbPath = join(dir, 'notifications.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    // Application Support may deny chmod via its ACL even when the file is
    // already private. Avoid a needless metadata write on every queue read.
    await ensurePrivateDatabaseFile(dbPath);
    db.exec(`PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, created_at TEXT NOT NULL,
        body TEXT NOT NULL, body_sha TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        claim_id TEXT, claimed_at TEXT, sent_at TEXT);`);
    return action(db);
  } finally { db.close(); }
}

export async function enqueueNotification({ id, kind, body, now = new Date(), cwd = process.cwd() }) {
  if (!/^[a-z0-9][a-z0-9_-]{0,99}$/.test(id) || !['morning', 'fatal'].includes(kind)
    || typeof body !== 'string' || !body.trim() || body.length > 30_000) throw new Error('INVALID_NOTIFICATION');
  return withStore(cwd, db => {
    db.prepare('INSERT OR IGNORE INTO notifications(id,kind,created_at,body,body_sha) VALUES (?,?,?,?,?)')
      .run(id, kind, now.toISOString(), body, sha(body));
    return view(db.prepare('SELECT * FROM notifications WHERE id=?').get(id));
  });
}

export async function refreshPendingMorningNotification({ id, body, cwd = process.cwd() }) {
  if (!/^morning-\d{4}-\d{2}-\d{2}$/.test(id) || typeof body !== 'string' || !body.trim() || body.length > 30_000)
    throw new Error('INVALID_NOTIFICATION');
  return withStore(cwd, db => {
    const result = db.prepare("UPDATE notifications SET body=?,body_sha=? WHERE id=? AND kind='morning' AND status='pending'")
      .run(body, sha(body), id);
    const row = db.prepare('SELECT * FROM notifications WHERE id=?').get(id);
    return { updated: result.changes === 1, notification: row ? view(row) : null };
  });
}

// Claim persists until delivery is confirmed from the chat history. Never turn a
// timeout into proof of delivery, and never automatically resend an uncertain one.
export async function notificationAction(action = 'peek', { cwd = process.cwd(), now = new Date(), id, claimId,
  bodySha, confirmedDelivered = false, confirmedNotDelivered = false } = {}) {
  if (!['peek', 'claim', 'sent', 'retry'].includes(action)) throw new Error('INVALID_NOTIFICATION_ACTION');
  return withStore(cwd, db => {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (action === 'sent' || action === 'retry') {
        const row = db.prepare('SELECT * FROM notifications WHERE id=?').get(id ?? '');
        if (!row || row.claim_id !== claimId || row.body_sha !== bodySha) throw new Error('NOTIFICATION_CLAIM_MISMATCH');
        if (action === 'sent') {
          if (!confirmedDelivered) throw new Error('DELIVERY_CONFIRMATION_REQUIRED');
          db.prepare("UPDATE notifications SET status='sent',sent_at=COALESCE(sent_at,?) WHERE id=?")
            .run(now.toISOString(), id);
        } else {
          if (row.status !== 'claimed' || !confirmedNotDelivered) throw new Error('NOT_DELIVERED_CONFIRMATION_REQUIRED');
          db.prepare("UPDATE notifications SET status='pending',claim_id=NULL,claimed_at=NULL WHERE id=?").run(id);
        }
      }
      let claimed = db.prepare("SELECT * FROM notifications WHERE status='claimed' ORDER BY created_at,id LIMIT 20").all();
      const delivery = [];
      if (action === 'claim' && !claimed.length) {
        for (const row of db.prepare("SELECT * FROM notifications WHERE status='pending' ORDER BY created_at,id LIMIT 5").all()) {
          const nonce = randomUUID();
          db.prepare("UPDATE notifications SET status='claimed',claim_id=?,claimed_at=? WHERE id=? AND status='pending'")
            .run(nonce, now.toISOString(), row.id);
          delivery.push(view({ ...row, status: 'claimed', claim_id: nonce, claimed_at: now.toISOString() }));
        }
        claimed = [];
      }
      const pendingCount = db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE status='pending'").get().n;
      db.exec('COMMIT');
      return { delivery, claimed: claimed.map(view), pendingCount,
        reconciliationRequired: claimed.length > 0 };
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  });
}
