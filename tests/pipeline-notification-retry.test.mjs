import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, copyFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dispatchPendingNotifications } from '../src/pipeline/notification-dispatch.mjs';
import { notificationAction, enqueueNotification } from '../src/pipeline/notifications.mjs';
import { loadPipelineConfig } from '../src/pipeline/evaluate.mjs';
import { buildNotificationRetryLaunchAgent, notificationRetryLaunchdLabel } from '../src/pipeline/launchd.mjs';
import { atomicJSON } from '../src/operations/batches.mjs';

async function setup(t) {
  const cwd = await mkdtemp('/private/tmp/pipeline-notification-retry-');
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, 'config'), { recursive: true });
  await copyFile('config/pipeline.json', join(cwd, 'config/pipeline.json'));
  return { cwd, config: await loadPipelineConfig(cwd), now: new Date('2026-10-19T21:10:00Z') };
}

test('active-writer衝突後は次の起動で通知をsentにし、失敗理由を朝報告に残す', async t => {
  const f = await setup(t), runtime = join(f.cwd, '.codex-runtime/pipeline'), day = '2026-10-20';
  await mkdir(join(runtime, 'morning'), { recursive: true });
  await atomicJSON(join(runtime, 'morning', `${day}.json`), { day, notificationId: `morning-${day}` });
  await writeFile(join(runtime, 'morning', `${day}.md`),
    `記事評価 ${day} 朝の報告\nUSAGE_LIMIT（直近24時間）：発生なし\n保存済み完成評価（キュー全体）：0件\n`);
  await enqueueNotification({ cwd: f.cwd, id: `morning-${day}`, kind: 'morning', body: '旧朝報告' });

  await assert.rejects(dispatchPendingNotifications({ ...f, runner: async () => ({ code: 1,
    stderr: 'thread-store conflict: thread already has an active writer', elapsedMs: 3 }) }),
  { code: 'NOTIFICATION_RESUME_FAILED' });
  let queue = await notificationAction('peek', { cwd: f.cwd, now: f.now });
  assert.equal(queue.pendingCount, 1);
  assert.equal(queue.claimed.length, 0);
  let receipt = JSON.parse(await readFile(join(runtime, 'notification-dispatch', `${day}.json`), 'utf8'));
  assert.equal(receipt.status, 'failed');
  assert.equal(receipt.attempts[0].failureReason, '通知用スレッドが別の書き込み中（active writer conflict）');
  assert.match(await readFile(join(runtime, 'morning', `${day}.md`), 'utf8'), /active writer conflict/);

  let deliveredBody = '';
  const delivered = await dispatchPendingNotifications({ ...f, runner: async options => {
    const claimed = await notificationAction('claim', { cwd: f.cwd, now: f.now });
    const row = [...claimed.claimed, ...claimed.delivery][0];
    assert.ok(row);
    deliveredBody = `${row.body}\n<!-- pipeline-notification id=${row.id} claim=${row.claimId} sha256=${row.bodySha} -->`;
    await writeFile(options.args[options.args.indexOf('--output-last-message') + 1], deliveredBody);
    return { code: 0, stdout: '', stderr: '', elapsedMs: 5 };
  } });
  assert.equal(delivered.status, 'delivered');
  assert.match(deliveredBody, /06:10 通知用スレッドが別の書き込み中（active writer conflict）/);
  queue = await notificationAction('peek', { cwd: f.cwd, now: f.now });
  assert.equal(queue.pendingCount, 0);
  assert.equal(queue.claimed.length, 0);
  receipt = JSON.parse(await readFile(join(runtime, 'notification-dispatch', `${day}.json`), 'utf8'));
  assert.deepEqual(receipt.attempts.map(attempt => attempt.status), ['failed', 'sent']);
});

test('通知再試行LaunchAgentは07:10・08:10・09:10だけを登録する', () => {
  const plist = buildNotificationRetryLaunchAgent({ cwd: '/tmp/project', node: '/tmp/node', path: '/tmp:/bin' });
  assert.match(plist, new RegExp(`<key>Label</key><string>${notificationRetryLaunchdLabel}</string>`));
  assert.match(plist, /<key>StartCalendarInterval<\/key><array>/);
  for (const hour of [7, 8, 9])
    assert.match(plist, new RegExp(`<key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>10</integer>`));
  assert.equal((plist.match(/<key>Hour<\/key>/g) ?? []).length, 3);
});
