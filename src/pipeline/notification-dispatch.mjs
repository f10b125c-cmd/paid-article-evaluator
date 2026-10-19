import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicJSON, readJSON, tokyoDay } from '../operations/batches.mjs';
import { acquireFileLock } from '../operations/file-lock.mjs';
import { pipelineError } from './evaluate.mjs';
import { prepareHealthNotifications } from './health.mjs';
import { notificationAction } from './notifications.mjs';
import { prepareMorning, refreshMorningUsageReport } from './manager.mjs';
import { runCommand } from './command.mjs';

const dispatchPrompt = '通知キューに未配信または配信確認待ちがあります。既存の通知専用手順をこの1ターンで実行し、必要な通知を日本語で報告してください。各通知の本文は最終回答にそのまま含め、本文・記事ファイル・画像は開かず、取得・読取・評価・保存・D1同期は行わないでください。今回の最終回答には既存手順で指定された配信確認コメントを付けてください。今回の回答を送信済みにするsent操作は行わないでください。完了した最終回答をこの起動元が照合してからsentにします。あわせて .codex-runtime/pipeline/schedule.json と runs/*.json のメタデータだけを読み、enabledFrom以後の最初の実行について、開始・終了時刻、状態、処理件数、保存・同期件数、工程時間、評価使用量、失敗コードを報告してください。';
const safeCode = error => /^[A-Z][A-Z0-9_]{2,100}$/.test(error?.code ?? error?.message ?? '')
  ? (error.code ?? error.message) : 'NOTIFICATION_RESUME_FAILED';
const markerFor = row => `<!-- pipeline-notification id=${row.id} claim=${row.claimId} sha256=${row.bodySha} -->`;

export async function dispatchPendingNotifications({ cwd = process.cwd(), config, now = new Date(), runner = runCommand } = {}) {
  if (!config || config.model !== 'gpt-6-luna' || config.notificationMode !== 'luna_thread'
    || !/^[a-f0-9-]{36}$/.test(config.notificationThreadId ?? '') || typeof config.codexBinary !== 'string')
    throw pipelineError('INVALID_NOTIFICATION_DISPATCH_CONFIG');
  const runtime = join(cwd, '.codex-runtime/pipeline'), day = tokyoDay(now);
  const receiptPath = join(runtime, 'notification-dispatch', `${day}.json`);
  let lock;
  try { lock = await acquireFileLock(join(runtime, 'notification-dispatch.lock'), 'NOTIFICATION_DISPATCH_RUNNING'); }
  catch (error) {
    if (error.message === 'NOTIFICATION_DISPATCH_RUNNING') return { status: 'already_running', day };
    throw error;
  }
  let tempDir;
  try {
    const schedule = await readJSON(join(runtime, 'schedule.json'));
    if (Number.isFinite(Date.parse(schedule?.enabledFrom)) && now.getTime() >= Date.parse(schedule.enabledFrom))
      await prepareMorning({ cwd, now });
    await refreshMorningUsageReport({ cwd, now });
    await prepareHealthNotifications({ cwd, now });
    const queue = await notificationAction('peek', { cwd, now });
    const claimedCountBefore = queue.claimed.length, pendingCountBefore = queue.pendingCount;
    if (!pendingCountBefore && !claimedCountBefore) return { status: 'idle', day, pendingCount: 0, claimedCount: 0 };

    const previous = await readJSON(receiptPath);
    if (previous?.status === 'running') {
      const started = Date.parse(previous.startedAt ?? '');
      if (Number.isFinite(started) && now.getTime() - started < 10 * 60_000)
        return { status: 'already_running', day };
    }
    await mkdir(join(runtime, 'notification-dispatch'), { recursive: true, mode: 0o700 });
    const startedAt = now.toISOString();
    await atomicJSON(receiptPath, { day, status: 'running', startedAt, threadId: config.notificationThreadId,
      pendingCountBefore, claimedCountBefore });

    tempDir = await mkdtemp(join(tmpdir(), 'pipeline-notification-resume-'));
    const outputPath = join(tempDir, 'last-message.txt');
    const result = await runner({ executable: config.codexBinary,
      args: ['exec', 'resume', '--json', '--model', config.model, '--output-last-message', outputPath,
        config.notificationThreadId, dispatchPrompt], cwd, timeoutMs: 300_000 });
    if (result.code !== 0 || result.timedOut || result.outputLimit)
      throw pipelineError('NOTIFICATION_RESUME_FAILED');
    let finalAnswer;
    try { finalAnswer = (await readFile(outputPath, 'utf8')).trim(); }
    catch { throw pipelineError('NOTIFICATION_FINAL_ANSWER_MISSING'); }
    if (!finalAnswer) throw pipelineError('NOTIFICATION_FINAL_ANSWER_MISSING');

    // `exec resume` returns only after the resumed thread has completed its turn.
    // Require both the full notification body and its unique confirmation marker
    // from that actual final answer before recording any notification as sent.
    const afterTurn = await notificationAction('peek', { cwd, now: new Date() });
    // Codex CLI's JSON stream also carries the completed assistant item. Use
    // that record alongside -o because some CLI builds serialize -o differently.
    const completedTurn = `${finalAnswer}\n${result.stdout ?? ''}`;
    const confirmed = afterTurn.claimed.filter(row => completedTurn.includes(row.body) && completedTurn.includes(markerFor(row)));
    for (const row of confirmed) await notificationAction('sent', { cwd, now: new Date(), id: row.id,
      claimId: row.claimId, bodySha: row.bodySha, confirmedDelivered: true });
    const remaining = await notificationAction('peek', { cwd, now: new Date() });
    const status = confirmed.length ? (remaining.pendingCount || remaining.claimed.length ? 'partially_delivered' : 'delivered') : 'unconfirmed';
    const receipt = { day, status, startedAt, completedAt: new Date().toISOString(), threadId: config.notificationThreadId,
      pendingCountBefore, claimedCountBefore, confirmedDeliveredCount: confirmed.length,
      pendingCount: remaining.pendingCount, claimedCount: remaining.claimed.length };
    await atomicJSON(receiptPath, receipt);
    return { status, day, confirmedDeliveredCount: confirmed.length,
      pendingCount: remaining.pendingCount, claimedCount: remaining.claimed.length };
  } catch (error) {
    const failure = safeCode(error);
    await mkdir(join(runtime, 'notification-dispatch'), { recursive: true, mode: 0o700 });
    await atomicJSON(receiptPath, { day, status: 'failed', failedAt: new Date().toISOString(),
      threadId: config.notificationThreadId, failure });
    throw pipelineError(failure);
  } finally {
    try { if (tempDir) await rm(tempDir, { recursive: true, force: true }); }
    finally { await lock.close(); }
  }
}
