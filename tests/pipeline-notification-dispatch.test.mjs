import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, copyFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { dispatchPendingNotifications } from '../src/pipeline/notification-dispatch.mjs';
import { notificationAction, enqueueNotification } from '../src/pipeline/notifications.mjs';
import { loadPipelineConfig } from '../src/pipeline/evaluate.mjs';
import { buildNotificationLaunchAgent, notificationLaunchdLabel, pipelineStartHours, buildLaunchAgent } from '../src/pipeline/launchd.mjs';

async function setup(t) {
  const cwd = await mkdtemp('/private/tmp/pipeline-notification-dispatch-');
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, 'config'), { recursive: true });
  await copyFile('config/pipeline.json', join(cwd, 'config/pipeline.json'));
  return { cwd, config: await loadPipelineConfig(cwd), now: new Date('2026-10-19T21:10:00Z') };
}

test('朝のlaunchdは通知待ちがない日はLunaを起動しない', async t => {
  const f = await setup(t); let calls = 0;
  const result = await dispatchPendingNotifications({ ...f, runner: async () => { calls++; return { code: 0 }; } });
  assert.equal(result.status, 'idle'); assert.equal(calls, 0);
});

test('pendingまたはclaimedがあるときだけ既存Lunaスレッドへ一度キューし、同日重複を防ぐ', async t => {
  const f = await setup(t), message = await enqueueNotification({ cwd: f.cwd, id: 'morning-2026-10-20', kind: 'morning', body: '架空の朝報告' });
  await notificationAction('claim', { cwd: f.cwd, now: f.now });
  const calls = [], runner = async options => { calls.push(options); return { code: 0, stdout: '', stderr: '', elapsedMs: 3 }; };
  const first = await dispatchPendingNotifications({ ...f, runner });
  assert.deepEqual(first, { status: 'queued', day: '2026-10-20', pendingCount: 0, claimedCount: 1 });
  assert.equal(calls.length, 1); assert.equal(calls[0].executable, f.config.codexBinary);
  assert.deepEqual(calls[0].args.slice(0, 3), ['queue', '--thread', f.config.notificationThreadId]);
  assert.match(calls[0].args.at(-1), /runs\/\*\.json のメタデータだけ/);
  assert.match(calls[0].args.at(-1), /本文・記事ファイル・画像は開かず/);
  assert.equal((await readFile(join(f.cwd, '.codex-runtime/pipeline/notification-dispatch/2026-10-20.json'), 'utf8')).includes(message.body), false);
  assert.equal((await dispatchPendingNotifications({ ...f, runner })).status, 'already_queued');
  assert.equal(calls.length, 1);
});

test('Lunaへのキューが失敗した日は成功記録を作らず、次の実行で再試行できる', async t => {
  const f = await setup(t); await enqueueNotification({ cwd: f.cwd, id: 'fatal-test', kind: 'fatal', body: '架空のエラー通知' });
  await assert.rejects(dispatchPendingNotifications({ ...f, runner: async () => ({ code: 1, stderr: 'unavailable' }) }), { code: 'NOTIFICATION_DISPATCH_FAILED' });
  assert.equal(await readFile(join(f.cwd, '.codex-runtime/pipeline/notification-dispatch/2026-10-20.json'), 'utf8').then(() => true, () => false), false);
});

test('launchd plistは毎日06:10に待ちを確認しpipelineは23時から6時に動く', () => {
  const notifier = buildNotificationLaunchAgent({ cwd: '/tmp/project', node: '/tmp/node', path: '/tmp:/bin' });
  assert.match(notifier, new RegExp(`<key>Label</key><string>${notificationLaunchdLabel}</string>`));
  assert.match(notifier, /<key>Hour<\/key><integer>6<\/integer><key>Minute<\/key><integer>10<\/integer>/);
  const pipeline = buildLaunchAgent({ cwd: '/tmp/project', node: '/tmp/node', path: '/tmp:/bin', hours: pipelineStartHours });
  assert.equal((pipeline.match(/<key>Hour<\/key>/g) ?? []).length, 8);
  assert.match(pipeline, /<key>Hour<\/key><integer>6<\/integer><key>Minute<\/key><integer>0<\/integer>/);
});
