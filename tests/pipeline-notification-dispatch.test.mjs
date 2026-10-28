import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, copyFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dispatchPendingNotifications } from '../src/pipeline/notification-dispatch.mjs';
import { notificationAction, enqueueNotification, ensurePrivateDatabaseFile } from '../src/pipeline/notifications.mjs';
import { loadPipelineConfig } from '../src/pipeline/evaluate.mjs';
import { buildNotificationLaunchAgent, notificationLaunchdLabel, buildLaunchAgent } from '../src/pipeline/launchd.mjs';
import { atomicJSON } from '../src/operations/batches.mjs';

async function setup(t) {
  const cwd = await mkdtemp('/private/tmp/pipeline-notification-dispatch-');
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, 'config'), { recursive: true });
  await copyFile('config/pipeline.json', join(cwd, 'config/pipeline.json'));
  return { cwd, config: await loadPipelineConfig(cwd), now: new Date('2026-10-19T21:10:00Z') };
}

test('通知DBがすでに0600ならACL環境でもchmodを試さない', async () => {
  let chmodCalls = 0;
  await ensurePrivateDatabaseFile('/application-support/notifications.sqlite', {
    statFile: async () => ({ mode: 0o100600 }),
    chmodFile: async () => { chmodCalls++; throw Object.assign(new Error('denied'), { code: 'EPERM' }); },
  });
  assert.equal(chmodCalls, 0);
});

test('新規通知DBの権限が広い場合は0600へ絞る', async () => {
  const calls = [];
  await ensurePrivateDatabaseFile('/tmp/notifications.sqlite', {
    statFile: async () => ({ mode: 0o100644 }),
    chmodFile: async (...args) => calls.push(args),
  });
  assert.deepEqual(calls, [['/tmp/notifications.sqlite', 0o600]]);
});

function resumeRunner(f, { omitEvidence = false, answerInStdout = false, exitCode = 0, answerCapture = value => {} } = {}) {
  return async options => {
    assert.equal(options.executable, f.config.codexBinary);
    assert.deepEqual(options.args.slice(0, 3), ['exec', 'resume', '--json']);
    assert.equal(options.args.at(-2), f.config.notificationThreadId);
    assert.equal(options.args[options.args.indexOf('--model') + 1], 'gpt-6-luna');
    assert.match(options.args.at(-1), /BEGIN\/ENDの区切り行は回答に含めず/);
    assert.match(options.args.at(-1), /要約、言い換え、再生成/);
    const delivery = await notificationAction('claim', { cwd: f.cwd, now: f.now });
    const rows = [...delivery.claimed, ...delivery.delivery];
    const answer = omitEvidence ? '通知を確認しましたが、今回は配信記録を出しません。' : rows
      .map(row => `${row.body}\n<!-- pipeline-notification id=${row.id} claim=${row.claimId} sha256=${row.bodySha} -->`).join('\n\n');
    answerCapture(answer);
    for (const row of rows) assert.ok(options.args.at(-1).includes(row.body));
    const outputPath = options.args[options.args.indexOf('--output-last-message') + 1];
    await writeFile(outputPath, answerInStdout ? 'CLI final-answer file differs' : answer);
    return { code: exitCode, stdout: answerInStdout ? JSON.stringify({ type: 'agentMessage', phase: 'final_answer', text: answer }) : '',
      stderr: exitCode ? 'private runner diagnostic' : '', elapsedMs: 3 };
  };
}

test('朝のlaunchdは通知待ちがない日はLunaを起動しない', async t => {
  const f = await setup(t); let calls = 0;
  const result = await dispatchPendingNotifications({ ...f, runner: async () => { calls++; return { code: 0 }; } });
  assert.equal(result.status, 'idle'); assert.equal(calls, 0);
});

test('6:10通知処理は朝報告が未作成なら先に生成してからLunaをresumeする', async t => {
  const f = await setup(t);
  await mkdir(join(f.cwd, '.codex-runtime/pipeline'), { recursive: true });
  await atomicJSON(join(f.cwd, '.codex-runtime/pipeline/schedule.json'), { enabledFrom: '2026-10-19T00:00:00Z' });
  let answer = '';
  const result = await dispatchPendingNotifications({ ...f, runner: resumeRunner(f, { answerCapture: value => { answer = value; } }) });
  assert.equal(result.status, 'delivered'); assert.equal(result.confirmedDeliveredCount, 1);
  assert.match(answer, /記事評価 2026-10-20 朝の報告/);
  const receipt = JSON.parse(await readFile(join(f.cwd, '.codex-runtime/pipeline/morning/2026-10-20.json'), 'utf8'));
  assert.equal(receipt.preparedAt, f.now.toISOString());
});

test('通知待ちがあれば既存Lunaスレッドをresumeし、実際の最終回答の本文と指紋が一致した通知だけsentにする', async t => {
  const f = await setup(t), message = await enqueueNotification({ cwd: f.cwd, id: 'morning-2026-10-20', kind: 'morning', body: '架空の朝報告' });
  await notificationAction('claim', { cwd: f.cwd, now: f.now });
  let answer = '';
  const result = await dispatchPendingNotifications({ ...f, runner: resumeRunner(f, { answerCapture: value => { answer = value; } }) });
  assert.equal(result.status, 'delivered'); assert.equal(result.confirmedDeliveredCount, 1);
  assert.match(answer, new RegExp(message.body)); assert.match(answer, new RegExp(message.bodySha));
  const pending = await notificationAction('peek', { cwd: f.cwd });
  assert.equal(pending.pendingCount, 0); assert.equal(pending.claimed.length, 0);
  const receipt = JSON.parse(await readFile(join(f.cwd, '.codex-runtime/pipeline/notification-dispatch/2026-10-20.json'), 'utf8'));
  assert.equal(receipt.status, 'delivered'); assert.equal(receipt.confirmedDeliveredCount, 1);
  assert.equal(JSON.stringify(receipt).includes(message.body), false);
});

test('resume失敗はclaimedからpendingへ戻し、次回の成功でsentにする。stderr本文も保存する', async t => {
  const f = await setup(t); await enqueueNotification({ cwd: f.cwd, id: 'fatal-test', kind: 'fatal', body: '架空のエラー通知' });
  const claimed = await notificationAction('claim', { cwd: f.cwd, now: f.now });
  assert.equal(claimed.delivery.length, 1);
  await assert.rejects(dispatchPendingNotifications({ ...f, runner: async () => ({ code: 1, stderr: 'unavailable' }) }), { code: 'NOTIFICATION_RESUME_FAILED' });
  const queue = await notificationAction('peek', { cwd: f.cwd });
  assert.equal(queue.pendingCount, 1); assert.equal(queue.claimed.length, 0);
  const receipt = JSON.parse(await readFile(join(f.cwd, '.codex-runtime/pipeline/notification-dispatch/2026-10-20.json'), 'utf8'));
  assert.equal(receipt.status, 'failed'); assert.equal(receipt.runner.exitCode, 1);
  assert.equal(receipt.runner.stderrBytes, Buffer.byteLength('unavailable'));
  assert.equal(receipt.runner.stderr, 'unavailable'); assert.equal(receipt.runner.stderrTruncated, false);
  assert.equal(receipt.retriedNotificationCount, 1);

  const delivered = await dispatchPendingNotifications({ ...f, runner: resumeRunner(f) });
  assert.equal(delivered.status, 'delivered'); assert.equal(delivered.confirmedDeliveredCount, 1);
  const finalQueue = await notificationAction('peek', { cwd: f.cwd });
  assert.equal(finalQueue.pendingCount, 0); assert.equal(finalQueue.claimed.length, 0);
  const db = new DatabaseSync(join(f.cwd, '.codex-runtime/pipeline/notifications.sqlite'));
  try { assert.equal(db.prepare('SELECT status FROM notifications WHERE id=?').get('fatal-test').status, 'sent'); }
  finally { db.close(); }
});

test('CLI終了コードが非0でも実際の最終回答が保存されていれば配信済みと確認する', async t => {
  const f = await setup(t); await enqueueNotification({ cwd: f.cwd, id: 'fatal-answer-nonzero', kind: 'fatal', body: '保存済み最終回答の通知' });
  const result = await dispatchPendingNotifications({ ...f, runner: resumeRunner(f, { exitCode: 1 }) });
  assert.equal(result.status, 'delivered'); assert.equal(result.confirmedDeliveredCount, 1);
  const queue = await notificationAction('peek', { cwd: f.cwd });
  assert.equal(queue.pendingCount, 0); assert.equal(queue.claimed.length, 0);
  const receipt = JSON.parse(await readFile(join(f.cwd, '.codex-runtime/pipeline/notification-dispatch/2026-10-20.json'), 'utf8'));
  assert.equal(receipt.status, 'delivered'); assert.equal(receipt.runner.exitCode, 1);
  assert.equal(receipt.runner.stderr, 'private runner diagnostic');
});

test('回答と配信確認コメントが揃わない通知はclaimedのままにする', async t => {
  const f = await setup(t); await enqueueNotification({ cwd: f.cwd, id: 'fatal-unconfirmed', kind: 'fatal', body: '未確認の通知' });
  const result = await dispatchPendingNotifications({ ...f, runner: resumeRunner(f, { omitEvidence: true }) });
  assert.equal(result.status, 'unconfirmed'); assert.equal(result.confirmedDeliveredCount, 0);
  const queue = await notificationAction('peek', { cwd: f.cwd });
  assert.equal(queue.claimed.length, 1); assert.equal(queue.claimed[0].id, 'fatal-unconfirmed');
});

test('Codex CLIのcompleted assistant eventも最終回答の証拠として照合する', async t => {
  const f = await setup(t); await enqueueNotification({ cwd: f.cwd, id: 'fatal-cli-event', kind: 'fatal', body: 'CLIイベント内の通知' });
  const result = await dispatchPendingNotifications({ ...f, runner: resumeRunner(f, { answerInStdout: true }) });
  assert.equal(result.status, 'delivered'); assert.equal(result.confirmedDeliveredCount, 1);
  const queue = await notificationAction('peek', { cwd: f.cwd });
  assert.equal(queue.pendingCount, 0); assert.equal(queue.claimed.length, 0);
});

test('06:10配信前に朝報告を更新し、直前のUSAGE_LIMITと日次トークン累計を含める', async t => {
  const f = await setup(t), day = '2026-10-20', runtime = join(f.cwd, '.codex-runtime/pipeline');
  await mkdir(join(runtime, 'morning'), { recursive: true }); await mkdir(join(runtime, 'runs'), { recursive: true });
  await writeFile(join(runtime, 'morning', `${day}.json`), JSON.stringify({ day, notificationId: `morning-${day}` }));
  await writeFile(join(runtime, 'morning', `${day}.md`), `記事評価 ${day} 朝の報告\nUSAGE_LIMIT（直近24時間）：発生なし\n保存済み完成評価（キュー全体）：0件\n`);
  await writeFile(join(runtime, 'runs', '11111111-1111-4111-8111-111111111111.json'), JSON.stringify({ articles: [
    { evaluationAttempts: [
      { observedAt: '2026-10-19T19:00:00.000Z', usage: { input_tokens: 2400, output_tokens: 250 } },
      { observedAt: '2026-10-19T20:59:00.000Z', failureClass: 'USAGE_LIMIT', usage: null },
    ] },
  ] }));
  const id = `morning-${day}`;
  await enqueueNotification({ cwd: f.cwd, id, kind: 'morning', body: '旧朝報告' });
  let answer = '';
  await dispatchPendingNotifications({ ...f, runner: resumeRunner(f, { answerCapture: value => { answer = value; } }) });
  assert.match(answer, /2026-10-20 05:59:00 JST/);
  assert.match(answer, /2026-10-20の累計：入力 2,400 \/ 出力 250 tokens/);
});

test('launchd plistは毎日06:10に通知を確認し、pipelineは毎時0分に起動する', () => {
  const notifier = buildNotificationLaunchAgent({ cwd: '/tmp/project', node: '/tmp/node', path: '/tmp:/bin' });
  assert.match(notifier, new RegExp(`<key>Label</key><string>${notificationLaunchdLabel}</string>`));
  assert.match(notifier, /<key>Hour<\/key><integer>6<\/integer><key>Minute<\/key><integer>10<\/integer>/);
  const pipeline = buildLaunchAgent({ cwd: '/tmp/project', node: '/tmp/node', path: '/tmp:/bin' });
  assert.match(pipeline, /<key>StartCalendarInterval<\/key><dict><key>Minute<\/key><integer>0<\/integer><\/dict>/);
  assert.equal((pipeline.match(/<key>Hour<\/key>/g) ?? []).length, 0);
});
