import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runLease, runNightWorker, nightWorkerOwner, morningDelivery, morningReportWindow } from '../src/operations/control.mjs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('新しいハートビートの別実行を追い出さず、所有者だけが更新・解放できる', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'article-lease-'));
  const now = '2026-10-16T14:00:00Z', owner = 'night-owner-one';
  assert.equal((await runLease('acquire', { baseDir, owner, now })).acquired, true);
  assert.equal((await runLease('acquire', { baseDir, owner: 'night-owner-two', now: '2026-10-16T14:10:00Z' })).reason, 'OTHER_RUN_ACTIVE');
  await assert.rejects(runLease('release', { baseDir, owner: 'night-owner-two', now }), /RUN_LEASE_NOT_OWNED/);
  await assert.rejects(runLease('heartbeat', { baseDir, owner: 'night-owner-two', now }), /RUN_LEASE_NOT_OWNED/);
  await runLease('heartbeat', { baseDir, owner, now: '2026-10-16T14:12:00Z' });
  assert.equal((await runLease('acquire', { baseDir, owner: 'night-owner-two', now: '2026-10-16T14:20:00Z' })).reason, 'OTHER_RUN_ACTIVE');
  await runLease('release', { baseDir, owner, now });
  assert.equal((await runLease('acquire', { baseDir, owner: 'night-owner-two', now })).acquired, true);
});

test('終了後に残った期限切れリースは停止確認待ちにせず自動復旧し、同時取得も一つに絞る', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'article-lease-stale-'));
  await runLease('acquire', { baseDir, owner: 'previous-owner', now: '2026-10-16T14:00:00Z' });
  const options = { baseDir, owner: 'current-owner', now: '2026-10-16T14:16:00Z' };
  const recovered = await runLease('acquire', options);
  assert.equal(recovered.acquired, true);
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.lease.recoveredFrom.owner, 'previous-owner');
  await assert.rejects(runLease('heartbeat', { ...options, owner: 'previous-owner' }), /RUN_LEASE_NOT_OWNED/);
  await assert.rejects(runLease('release', { ...options, owner: 'previous-owner' }), /RUN_LEASE_NOT_OWNED/);
  await runLease('release', options);
  const results = await Promise.allSettled(['parallel-one', 'parallel-two'].map(owner => runLease('acquire', { ...options, owner })));
  assert.equal(results.filter(r => r.status === 'fulfilled' && r.value.acquired).length, 1);
});

test('03:20で終了してリースだけ残った後も、後続の定期起動が利用者確認なしで再開できる', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'article-lease-night-recovery-'));
  await runLease('acquire', { baseDir, owner: 'previous-night-run', now: '2026-10-16T18:20:00Z' });
  const blocked = await runLease('acquire', { baseDir, owner: 'next-night-run', now: '2026-10-16T18:30:00Z' });
  assert.equal(blocked.reason, 'OTHER_RUN_ACTIVE');
  await assert.rejects(runLease('heartbeat', { baseDir, owner: 'previous-night-run', now: '2026-10-16T18:40:00Z' }), /RUN_LEASE_EXPIRED_REACQUIRE_REQUIRED/);
  assert.equal((await runLease('acquire', { baseDir, owner: 'next-night-run', now: '2026-10-16T18:40:00Z' })).acquired, true);
});

test('同じ専用チャットは新しい通知でも同じ所有者として再入し、有効な自分のリースで止まらない', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'article-worker-reentrant-'));
  const first = await runNightWorker('acquire', { baseDir, now: '2026-10-16T20:31:00Z', owner: 'old-per-turn-uuid' });
  const next = await runNightWorker('acquire', { baseDir, now: '2026-10-16T20:32:00Z', owner: 'new-per-turn-uuid' });
  assert.equal(first.acquired, true);
  assert.equal(next.acquired, true);
  assert.equal(next.lease.owner, nightWorkerOwner);
  assert.equal(next.lease.acquiredAt, first.lease.acquiredAt);
  assert.equal((await runNightWorker('heartbeat', { baseDir, now: '2026-10-16T20:52:00Z' })).reacquired, true);
});

test('旧leaseコマンドに異なるUUIDが残っても、workerコマンドと同じ単一所有者を使う', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'article-worker-cli-'));
  const script = fileURLToPath(new URL('../scripts/night-control.mjs', import.meta.url));
  const call = args => JSON.parse(execFileSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' }));
  const first = call(['lease', 'acquire', '--owner=first-legacy-owner']);
  const second = call(['lease', 'acquire', '--owner=second-legacy-owner']);
  const third = call(['worker', 'acquire']);
  assert.equal(first.acquired, true);
  assert.equal(second.acquired, true);
  assert.equal(third.acquired, true);
  assert.equal(first.lease.owner, nightWorkerOwner);
  assert.equal(second.lease.owner, first.lease.owner);
  assert.equal(third.lease.owner, first.lease.owner);
  assert.equal(call(['lease', 'heartbeat', '--owner=obsolete-owner']).renewed, true);
});

test('6時前は送信せず、23時を越えてもその朝の報告対象を前夜の取得日へ固定する', () => {
  assert.equal(morningReportWindow('2026-10-15T20:59:59Z').due, false);
  assert.deepEqual(morningReportWindow('2026-10-15T21:00:00Z'), { due: true, day: '2026-10-16', batchDate: '2026-10-15' });
  assert.equal(morningReportWindow('2026-10-16T14:30:00Z').batchDate, '2026-10-15');
});

test('6時報告は送信前の予約と送信済みを区別し、翌朝には再び報告できる', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'article-morning-once-'));
  const now = '2026-10-15T21:00:00Z';
  assert.equal((await morningDelivery('claim', { baseDir, now: '2026-10-15T20:50:00Z' })).deliver, false);
  const claim = await morningDelivery('claim', { baseDir, now });
  assert.equal(claim.deliver, true);
  assert.equal((await morningDelivery('claim', { baseDir, now })).reason, 'REPORT_DELIVERY_IN_PROGRESS');
  await assert.rejects(morningDelivery('sent', { baseDir, now, claimId: 'another-claim' }), /MORNING_REPORT_CLAIM_MISMATCH/);
  await morningDelivery('sent', { baseDir, now, claimId: claim.claimId });
  assert.equal((await morningDelivery('claim', { baseDir, now: '2026-10-16T00:00:00Z' })).reason, 'ALREADY_SENT');
  assert.equal((await morningDelivery('claim', { baseDir, now: '2026-10-16T21:00:00Z' })).deliver, true);
});

test('送信途中に停止した報告は履歴と照合して復旧し、未送信なのに送信済み扱いにしない', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'article-morning-recovery-'));
  const claim = await morningDelivery('claim', { baseDir, now: '2026-10-15T21:00:00Z' });
  const now = '2026-10-15T21:16:00Z';
  assert.equal((await morningDelivery('claim', { baseDir, now })).reason, 'REPORT_DELIVERY_NEEDS_RECONCILIATION');
  await assert.rejects(morningDelivery('retry', { baseDir, now, claimId: claim.claimId }), /CONFIRMATION_REQUIRED/);
  const retried = await morningDelivery('retry', { baseDir, now, claimId: claim.claimId, confirmedNotDelivered: true });
  assert.equal(retried.deliver, true);
  assert.notEqual(retried.claimId, claim.claimId);
  await assert.rejects(morningDelivery('sent', { baseDir, now, claimId: claim.claimId }), /MORNING_REPORT_CLAIM_MISMATCH/);
});
