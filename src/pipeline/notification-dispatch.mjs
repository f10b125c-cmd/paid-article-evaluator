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
const stderrReceipt = stderr => {
  const value = String(stderr ?? '');
  const bytes = Buffer.from(value);
  const limit = 16 * 1024;
  if (bytes.length <= limit) return { stderr: value, stderrTruncated: false };
  return { stderr: `[末尾16KBのみ保存]\n${bytes.subarray(-limit).toString('utf8')}`, stderrTruncated: true };
};
const failureReasonFor = (result, failure) => {
  const stderr = String(result?.stderr ?? '');
  if (/already has an active writer|active writer/i.test(stderr))
    return '通知用スレッドが別の書き込み中（active writer conflict）';
  if (result?.timedOut) return 'Lunaのresumeがタイムアウトしました';
  if (result?.aborted) return 'Lunaのresumeが中断されました';
  if (Number.isInteger(result?.code) && result.code !== 0) return `Lunaのresumeが終了コード${result.code}で失敗しました`;
  return `通知配信に失敗しました（${failure}）`;
};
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
const runnerDiagnostics = (result, { includeStderr = false } = {}) => result ? {
  exitCode: Number.isInteger(result.code) ? result.code : null,
  signal: typeof result.signal === 'string' && /^[A-Z0-9]+$/.test(result.signal) ? result.signal : null,
  timedOut: Boolean(result.timedOut), outputLimit: Boolean(result.outputLimit), aborted: Boolean(result.aborted),
  ...(Number.isFinite(result.elapsedMs) ? { elapsedMs: result.elapsedMs } : {}),
  stdoutBytes: Buffer.byteLength(String(result.stdout ?? '')), stderrBytes: Buffer.byteLength(String(result.stderr ?? '')),
  ...(includeStderr ? stderrReceipt(result.stderr) : {}),
} : undefined;

async function retryUnconfirmedClaims({ cwd, claimed, confirmedIds }) {
  const claimedIds = new Set(claimed.filter(row => !confirmedIds.has(row.id)).map(row => row.id));
  if (!claimedIds.size) return 0;
  const current = await notificationAction('peek', { cwd, now: new Date() });
  let retried = 0;
  for (const row of current.claimed) {
    if (!claimedIds.has(row.id)) continue;
    const original = claimed.find(item => item.id === row.id && item.claimId === row.claimId && item.bodySha === row.bodySha);
    if (!original) continue;
    await notificationAction('retry', { cwd, now: new Date(), id: row.id, claimId: row.claimId,
      bodySha: row.bodySha, confirmedNotDelivered: true });
    retried++;
  }
  return retried;
}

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
  let tempDir, runnerResult, resumeStarted = false, claimed = [], confirmedIds = new Set(), retriedNotificationCount = 0;
  let startedAt, attempts = [];
  try {
    const schedule = await readJSON(join(runtime, 'schedule.json'));
    if (Number.isFinite(Date.parse(schedule?.enabledFrom)) && now.getTime() >= Date.parse(schedule.enabledFrom))
      await prepareMorning({ cwd, now });
    await refreshMorningUsageReport({ cwd, now });
    await prepareHealthNotifications({ cwd, now });
    const queue = await notificationAction('peek', { cwd, now });
    const claimedCountBefore = queue.claimed.length, pendingCountBefore = queue.pendingCount;
    if (!pendingCountBefore && !claimedCountBefore) return { status: 'idle', day, pendingCount: 0, claimedCount: 0 };
    claimed = queue.claimed.length ? queue.claimed
      : (await notificationAction('claim', { cwd, now })).delivery;
    if (!claimed.length) throw pipelineError('NOTIFICATION_CLAIM_MISSING');

    const previous = await readJSON(receiptPath);
    if (previous?.status === 'running') {
      const started = Date.parse(previous.startedAt ?? '');
      if (Number.isFinite(started) && now.getTime() - started < 10 * 60_000)
        return { status: 'already_running', day };
    }
    attempts = Array.isArray(previous?.attempts) ? previous.attempts
      : previous?.status === 'failed' ? [{ startedAt: previous.startedAt ?? previous.failedAt,
        failedAt: previous.failedAt, status: 'failed', failure: previous.failure,
        failureReason: previous.failureReason ?? failureReasonFor(previous.runner, previous.failure),
        ...(previous.runner ? { runner: previous.runner } : {}) }] : [];
    await mkdir(join(runtime, 'notification-dispatch'), { recursive: true, mode: 0o700 });
    startedAt = now.toISOString();
    attempts = [...attempts, { startedAt, status: 'running' }];
    await atomicJSON(receiptPath, { day, status: 'running', startedAt, threadId: config.notificationThreadId,
      pendingCountBefore, claimedCountBefore, attempts });

    tempDir = await mkdtemp(join(tmpdir(), 'pipeline-notification-resume-'));
    const outputPath = join(tempDir, 'last-message.txt');
    const writableRuntime = await realpath(runtime);
    resumeStarted = true;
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
    confirmedIds = new Set(confirmed.map(row => row.id));
    for (const row of confirmed) await notificationAction('sent', { cwd, now: new Date(), id: row.id,
      claimId: row.claimId, bodySha: row.bodySha, confirmedDelivered: true });
    const runnerFailed = runnerResult.code !== 0 || runnerResult.timedOut || runnerResult.outputLimit || runnerResult.aborted;
    if (runnerFailed) retriedNotificationCount = await retryUnconfirmedClaims({ cwd, claimed, confirmedIds });
    if (!confirmed.length && runnerFailed) throw pipelineError('NOTIFICATION_RESUME_FAILED');
    if (!confirmed.length && !finalAnswer && !completedAssistantText(runnerResult.stdout))
      throw pipelineError('NOTIFICATION_FINAL_ANSWER_MISSING');
    const remaining = await notificationAction('peek', { cwd, now: new Date() });
    const status = confirmed.length ? (remaining.pendingCount || remaining.claimed.length ? 'partially_delivered' : 'delivered') : 'unconfirmed';
    const completedAt = new Date().toISOString();
    attempts[attempts.length - 1] = { startedAt, completedAt,
      status: status === 'delivered' ? 'sent' : status,
      ...(runnerFailed ? { failureReason: failureReasonFor(runnerResult, 'NOTIFICATION_RESUME_FAILED'),
        runner: runnerDiagnostics(runnerResult, { includeStderr: true }) } : {}) };
    const receipt = { day, status, startedAt, completedAt, threadId: config.notificationThreadId,
      pendingCountBefore, claimedCountBefore, confirmedDeliveredCount: confirmed.length,
      pendingCount: remaining.pendingCount, claimedCount: remaining.claimed.length,
      ...(runnerFailed ? { runner: runnerDiagnostics(runnerResult, { includeStderr: true }) } : {}),
      retriedNotificationCount, attempts };
    await atomicJSON(receiptPath, receipt);
    return { status, day, confirmedDeliveredCount: confirmed.length,
      pendingCount: remaining.pendingCount, claimedCount: remaining.claimed.length };
  } catch (error) {
    const failure = safeCode(error);
    if (resumeStarted && !retriedNotificationCount) {
      try { retriedNotificationCount = await retryUnconfirmedClaims({ cwd, claimed, confirmedIds }); }
      catch { /* Preserve the original failure receipt; the current queue state remains inspectable. */ }
    }
    let queueState;
    try { queueState = await notificationAction('peek', { cwd, now: new Date() }); } catch { /* keep the primary failure */ }
    await mkdir(join(runtime, 'notification-dispatch'), { recursive: true, mode: 0o700 });
    const failureReason = failureReasonFor(resumeStarted ? runnerResult : null, failure);
    const failedAt = new Date().toISOString();
    if (resumeStarted && attempts.length) attempts[attempts.length - 1] = {
      startedAt, failedAt, status: 'failed', failure, failureReason,
      ...(runnerResult ? { runner: runnerDiagnostics(runnerResult, { includeStderr: true }) } : {}),
    };
    await atomicJSON(receiptPath, { day, status: 'failed', failedAt,
      threadId: config.notificationThreadId, failure, failureReason,
      ...(runnerResult ? { runner: runnerDiagnostics(runnerResult, { includeStderr: true }) } : {}),
      retriedNotificationCount, attempts,
      ...(queueState ? { pendingCount: queueState.pendingCount, claimedCount: queueState.claimed.length } : {}) });
    try { await refreshMorningUsageReport({ cwd, now }); } catch { /* Keep the dispatch failure and queue receipt authoritative. */ }
    throw pipelineError(failure);
  } finally {
    try { if (tempDir) await rm(tempDir, { recursive: true, force: true }); }
    finally { await lock.close(); }
  }
}
