import { mkdir, open, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicJSON, readJSON, tokyoDay } from './batches.mjs';
import { leaseDurationMs } from './lease-guard.mjs';
import { acquireFileLock } from './file-lock.mjs';

export { leaseDurationMs } from './lease-guard.mjs';
// 一本の専用チャットの再開は、別ワーカーの起動ではない。
export const nightWorkerOwner = 'night-01a103a3-e07d-7372-81a1-5cf2c58e33bb';
const validOwner = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{8,100}$/.test(value);

// 短い状態更新だけを排他する。取得・採点・ネットワーク待機中は保持しない。
async function updateControl(baseDir, action) {
  const dir = join(baseDir, 'operations');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const guardPath = join(dir, 'control-update.lock');
  const guard = await acquireFileLock(guardPath, 'CONTROL_UPDATE_BUSY');
  try {
    return await action(dir);
  } finally { await guard.close(); }
}

export async function runLease(action, { owner, now = new Date(), baseDir = resolve('.app-data'), exclusive = false, leaseId = null } = {}) {
  if (!['acquire', 'heartbeat', 'release', 'status'].includes(action) || (action !== 'status' && !validOwner(owner))) throw new Error('INVALID_RUN_LEASE_INPUT');
  const instant = new Date(now).getTime();
  if (!Number.isFinite(instant)) throw new Error('INVALID_RUN_LEASE_TIME');
  return updateControl(baseDir, async dir => {
    const path = join(dir, 'run-lease.json'), saved = await readJSON(path);
    const stamp = new Date(instant).toISOString();
    const expired = saved ? instant - Date.parse(saved.heartbeatAt) > leaseDurationMs : false;
    if (saved && (!validOwner(saved.owner) || !Number.isFinite(Date.parse(saved.heartbeatAt)))) throw new Error('RUN_LEASE_CORRUPT');
    if (action === 'status') return { lease: saved, expired };
    if (action === 'acquire') {
      if (saved && !expired && (saved.owner !== owner || exclusive || saved.leaseId))
        return { acquired: false, reason: 'OTHER_RUN_ACTIVE', lease: saved };
      // リースの期限切れ自体を復旧条件にする。取得・更新は同じ短期ロックで排他する。
      // 専用チャットは一本で運用し、旧所有者が再開してもheartbeatで所有権を再検査する。
      const recoveredFrom = saved && expired ? { owner: saved.owner, heartbeatAt: saved.heartbeatAt } : null;
      const next = { owner, acquiredAt: saved?.owner === owner && !expired ? saved.acquiredAt : stamp, heartbeatAt: stamp,
        ...(recoveredFrom ? { recoveredFrom } : {}), ...(exclusive ? { leaseId: randomUUID() } : {}) };
      await atomicJSON(path, next);
      return { acquired: true, recovered: Boolean(recoveredFrom), lease: next };
    }
    if (saved?.owner !== owner || saved?.leaseId && saved.leaseId !== leaseId) throw new Error('RUN_LEASE_NOT_OWNED');
    if (action === 'heartbeat') {
      if (expired) throw new Error('RUN_LEASE_EXPIRED_REACQUIRE_REQUIRED');
      await atomicJSON(path, { ...saved, heartbeatAt: stamp });
      return { renewed: true, owner };
    }
    await unlink(path);
    return { released: true, owner };
  });
}

export async function runNightWorker(action, { baseDir, now } = {}) {
  const options = { owner: nightWorkerOwner, baseDir, now };
  let result;
  try { result = await runLease(action, options); }
  catch (error) {
    if (action !== 'heartbeat' || error.message !== 'RUN_LEASE_EXPIRED_REACQUIRE_REQUIRED') throw error;
    result = { ...await runLease('acquire', options), reacquired: true };
  }
  return { mode: 'single_thread', workerOwner: nightWorkerOwner, ...result };
}

export function morningReportWindow(now = new Date()) {
  const instant = new Date(now).getTime();
  if (!Number.isFinite(instant)) throw new Error('INVALID_MORNING_REPORT_TIME');
  const local = new Date(instant + 9 * 3600_000);
  return { due: local.getUTCHours() >= 6, day: tokyoDay(now), batchDate: tokyoDay(new Date(instant - 24 * 3600_000)) };
}

export async function morningDelivery(action, { claimId = null, confirmedNotDelivered = false, now = new Date(), baseDir = resolve('.app-data') } = {}) {
  if (!['claim', 'sent', 'retry'].includes(action)) throw new Error('INVALID_MORNING_DELIVERY_ACTION');
  const window = morningReportWindow(now);
  if (!window.due) return { deliver: false, reason: 'BEFORE_06_JST', ...window };
  return updateControl(baseDir, async dir => {
    const path = join(dir, `morning-report-${window.day}.json`), saved = await readJSON(path);
    if (saved?.status === 'sent') return { deliver: false, reason: 'ALREADY_SENT', ...window };
    if (action === 'sent') {
      if (!saved || saved.claimId !== claimId) throw new Error('MORNING_REPORT_CLAIM_MISMATCH');
      await atomicJSON(path, { ...saved, status: 'sent', sentAt: new Date(now).toISOString() });
      return { recorded: true, ...window };
    }
    if (action === 'retry' && (!saved || saved.claimId !== claimId || !confirmedNotDelivered))
      throw new Error('MORNING_REPORT_NOT_DELIVERED_CONFIRMATION_REQUIRED');
    if (saved && new Date(now).getTime() - Date.parse(saved.claimedAt) <= leaseDurationMs)
      return { deliver: false, reason: 'REPORT_DELIVERY_IN_PROGRESS', ...window };
    if (saved && action !== 'retry') return { deliver: false, reason: 'REPORT_DELIVERY_NEEDS_RECONCILIATION', claimId: saved.claimId, ...window };
    const next = { ...window, claimId: randomUUID(), status: 'claimed', claimedAt: new Date(now).toISOString() };
    await atomicJSON(path, next);
    return { deliver: true, ...next };
  });
}
