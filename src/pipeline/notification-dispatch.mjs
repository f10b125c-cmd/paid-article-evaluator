import { mkdtemp, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicJSON, readJSON, tokyoDay } from '../operations/batches.mjs';
import { acquireFileLock } from '../operations/file-lock.mjs';
import { pipelineError } from './evaluate.mjs';
import { prepareHealthNotifications } from './health.mjs';
import { notificationAction } from './notifications.mjs';
import { prepareMorning, refreshMorningUsageReport } from './manager.mjs';
import { runCommand } from './command.mjs';

const dispatchPrompt = rows => `この既存スレッドの最終回答に、以下の各通知本文を文字どおりコピーしてください。BEGIN/ENDの区切り行は回答に含めず、その内側の本文だけを一字一句同じ順番・改行・句読点で出力します。要約、言い換え、再生成、コードフェンス、前置き、見出しの追加は禁止です。各本文の直後に対応する配信確認マーカーをそのまま出してください。出力前に全文を見比べて、1文字でも違う場合は修正してください。記事ファイル・画像・通知DB・他のプロジェクトファイルは開かず、取得・読取・評価・保存・同期・通知状態変更は行わないでください。過去の会話にある別日の報告依頼は実行しないでください。\n\n${rows.map(row => `----- BEGIN NOTIFICATION ${row.id} -----\n${row.body}\n----- END NOTIFICATION ${row.id} -----\n${markerFor(row)}`).join('\n\n')}`;
const safeCode = error => /^[A-Z][A-Z0-9_]{2,100}$/.test(error?.code ?? error?.message ?? '')
  ? (error.code ?? error.message) : 'NOTIFICATION_RESUME_FAILED';
const markerFor = row => `<!-- pipeline-notification id=${row.id} claim=${row.claimId} sha256=${row.bodySha} -->`;
const completedAssistantText = stdout => {
  const texts = [];
  for (const line of String(stdout ?? '').split(/\r?\n/).filter(Boolean)) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.type === 'agentMessage' && event.phase === 'final_answer' && typeof event.text === 'string')
      texts.push(event.text);
    if (event?.type === 'item.completed' && ['agent_message', 'assistant_message'].includes(event.item?.type)
      && typeof event.item.text === 'string') texts.push(event.item.text);
  }
  return texts.join('\n');
};
const runnerDiagnostics = result => result ? {
  exitCode: Number.isInteger(result.code) ? result.code : null,
  signal: typeof result.signal === 'string' && /^[A-Z0-9]+$/.test(result.signal) ? result.signal : null,
  timedOut: Boolean(result.timedOut), outputLimit: Boolean(result.outputLimit), aborted: Boolean(result.aborted),
  ...(Number.isFinite(result.elapsedMs) ? { elapsedMs: result.elapsedMs } : {}),
  stdoutBytes: Buffer.byteLength(String(result.stdout ?? '')), stderrBytes: Buffer.byteLength(String(result.stderr ?? '')),
} : undefined;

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
  let tempDir, runnerResult;
  try {
    const schedule = await readJSON(join(runtime, 'schedule.json'));
    if (Number.isFinite(Date.parse(schedule?.enabledFrom)) && now.getTime() >= Date.parse(schedule.enabledFrom))
      await prepareMorning({ cwd, now });
    await refreshMorningUsageReport({ cwd, now });
    await prepareHealthNotifications({ cwd, now });
    const queue = await notificationAction('peek', { cwd, now });
    const claimedCountBefore = queue.claimed.length, pendingCountBefore = queue.pendingCount;
    if (!pendingCountBefore && !claimedCountBefore) return { status: 'idle', day, pendingCount: 0, claimedCount: 0 };
    const claimed = queue.claimed.length ? queue.claimed
      : (await notificationAction('claim', { cwd, now })).delivery;
    if (!claimed.length) throw pipelineError('NOTIFICATION_CLAIM_MISSING');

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
    const writableRuntime = await realpath(runtime);
    runnerResult = await runner({ executable: config.codexBinary,
      args: ['exec', 'resume', '--json', '--model', config.model,
        '-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([writableRuntime])}`,
        '--output-last-message', outputPath,
        config.notificationThreadId, dispatchPrompt(claimed)], cwd, timeoutMs: 300_000 });
    let finalAnswer;
    try { finalAnswer = (await readFile(outputPath, 'utf8')).trim(); }
    catch { finalAnswer = ''; }

    // `exec resume` returns only after the resumed thread has completed its turn.
    // Require both the full notification body and its unique confirmation marker
    // from the actual final answer before recording any notification as sent.
    const afterTurn = await notificationAction('peek', { cwd, now: new Date() });
    // The output file is written only for a completed answer. Some CLI builds
    // also expose that answer as a structured final assistant event on stdout.
    // Never use arbitrary stdout/stderr or a process exit code as delivery proof.
    const completedTurn = `${finalAnswer}\n${completedAssistantText(runnerResult.stdout)}`;
    const confirmed = afterTurn.claimed.filter(row => completedTurn.includes(row.body) && completedTurn.includes(markerFor(row)));
    for (const row of confirmed) await notificationAction('sent', { cwd, now: new Date(), id: row.id,
      claimId: row.claimId, bodySha: row.bodySha, confirmedDelivered: true });
    const runnerFailed = runnerResult.code !== 0 || runnerResult.timedOut || runnerResult.outputLimit || runnerResult.aborted;
    if (!confirmed.length && runnerFailed) throw pipelineError('NOTIFICATION_RESUME_FAILED');
    if (!confirmed.length && !finalAnswer && !completedAssistantText(runnerResult.stdout))
      throw pipelineError('NOTIFICATION_FINAL_ANSWER_MISSING');
    const remaining = await notificationAction('peek', { cwd, now: new Date() });
    const status = confirmed.length ? (remaining.pendingCount || remaining.claimed.length ? 'partially_delivered' : 'delivered') : 'unconfirmed';
    const receipt = { day, status, startedAt, completedAt: new Date().toISOString(), threadId: config.notificationThreadId,
      pendingCountBefore, claimedCountBefore, confirmedDeliveredCount: confirmed.length,
      pendingCount: remaining.pendingCount, claimedCount: remaining.claimed.length,
      ...(runnerFailed ? { runner: runnerDiagnostics(runnerResult) } : {}) };
    await atomicJSON(receiptPath, receipt);
    return { status, day, confirmedDeliveredCount: confirmed.length,
      pendingCount: remaining.pendingCount, claimedCount: remaining.claimed.length };
  } catch (error) {
    const failure = safeCode(error);
    await mkdir(join(runtime, 'notification-dispatch'), { recursive: true, mode: 0o700 });
    await atomicJSON(receiptPath, { day, status: 'failed', failedAt: new Date().toISOString(),
      threadId: config.notificationThreadId, failure,
      ...(runnerResult ? { runner: runnerDiagnostics(runnerResult) } : {}) });
    throw pipelineError(failure);
  } finally {
    try { if (tempDir) await rm(tempDir, { recursive: true, force: true }); }
    finally { await lock.close(); }
  }
}
