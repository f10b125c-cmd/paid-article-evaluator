import { mkdir, readFile, readdir, rm, realpath, writeFile, lstat, rename } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runLease } from '../operations/control.mjs';
import { assertPipelineLease } from '../operations/lease-guard.mjs';
import { atomicJSON, readJSON, readBatch, listBatches, dueBatchDate, tokyoDay } from '../operations/batches.mjs';
import { executionStatus } from '../operations/execution.mjs';
import { listReports, loadReportStates, recoverReportRevisions } from '../reports/report-store.mjs';
import { refreshEvaluationQueue, nextPending, markArticleIneligible, markRepeatedFailureNeedsFix, requiredFixFailureLimit } from '../discovery/evaluation-queue.mjs';
import { evaluationCompletion } from '../reports/completion.mjs';
import { buildMorningStatus, formatMorningStatus } from '../../scripts/report-morning-status.mjs';
import { evaluateStaged, saveEvaluated, loadPipelineConfig, checkWindowsCodexBinary, pipelineError } from './evaluate.mjs';
import { unverifiedIds } from './sync.mjs';
import { enqueueNotification, refreshPendingMorningNotification } from './notifications.mjs';
import { pipelineHealthStatus } from './health.mjs';
import { closeInterruptedRuns, countConsecutiveInterruptedArticleRuns, listInterruptedRuns } from './run-history.mjs';
import { runCommand } from './command.mjs';
import { formatUsageLimitSummary, usageLimitSummary } from './usage-report.mjs';
import { mapWithConcurrency } from '../operations/map-with-concurrency.mjs';

const uuid = /^[a-f0-9-]{36}$/;
const articleHash = (site, url) => createHash('sha256').update(`${site}\n${url}`).digest('hex');
const fatalCodes = new Set(['USAGE_LIMIT', 'AUTHENTICATION', 'MODEL_UNAVAILABLE', 'CODEX_BINARY_NOT_FOUND', 'CODEX_BINARY_UNAVAILABLE']);
const staleSaveInputs = new Set(['REVISION_MUST_COMPLETE_PUBLIC_READING', 'REPORT_REVISION_STALE']);
const maxArticleLookaheadMs = 300_000;
const minimumSyncRateSampleCount = 5;
const syncSafetyFactor = 1.5;
const syncCommandOverheadMs = 30_000;
const pmsetCommand = process.platform === 'darwin' ? '/usr/bin/pmset' : 'pmset';
let pmsetLogPromise;
export const collectionIncomplete = batch => !batch || ['brain', 'note', 'tips'].some(site => ['new', 'popular']
  .some(kind => !['target_reached', 'disabled'].includes(batch.coverage?.[`${site}_${kind}`]?.status)));
export function safeFailure(error) {
  const text = String(error.code ?? error.message ?? error);
  if (/USAGE_LIMIT|usage.limit|quota|rate.limit|429/i.test(text)) return 'USAGE_LIMIT';
  if (/AUTHENTICATION|unauthorized|not logged in|401|token.*expired/i.test(text)) return 'AUTHENTICATION';
  return /^[A-Z][A-Z0-9_]{2,100}$/.test(text) ? text : 'PIPELINE_STEP_FAILED';
}
export function commandFailure(result, step) {
  let error; try { error = JSON.parse(result.stderr.trim().split('\n').at(-1)); } catch { /* legacy CLI uses error stacks */ }
  const structured = error?.reason?.code ?? error?.code;
  if (typeof structured === 'string' && /^[A-Z][A-Z0-9_]{2,100}$/.test(structured)) return safeFailure({ code: structured });
  const d1 = result.stderr.match(/D1_COMMAND_FAILED:(AUTHENTICATION|DNS|PERMISSION|TIMEOUT|INVALID_RESPONSE|REMOTE_COMMAND)/)?.[1];
  if (d1) return d1 === 'AUTHENTICATION' ? d1 : `D1_${d1}`;
  const known = result.stderr.match(/\b(D1_READBACK_MISMATCH|D1_READBACK_MISSING|D1_DISCOVERY_READBACK_MISMATCH|D1_SYNC_ALREADY_RUNNING|REPORT_REVISION_IN_PROGRESS|RUN_LEASE_NOT_OWNED|RUN_LEASE_EXPIRED_REACQUIRE_REQUIRED)\b/)?.[1];
  if (known) return known;
  if (/authentication|unauthorized|401|token.*expired/i.test(result.stderr)) return 'AUTHENTICATION';
  if (/ENOTFOUND|getaddrinfo|DNS_RESOLUTION_FAILED/i.test(result.stderr)) return `${step}_DNS`;
  return result.timedOut ? `${step}_TIMEOUT` : result.outputLimit ? `${step}_OUTPUT_LIMIT` : `${step}_FAILED`;
}
function structuredFailure(result) {
  for (const line of result.stderr.trim().split('\n').reverse()) {
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object' && (typeof value.code === 'string' || value.reason?.stage || value.stage)) return value;
    } catch { /* Inspect only structured safe error lines. */ }
  }
  return null;
}
function publicReadDiagnosticValue(value) {
  try {
    if (value.status !== 'staged') return null;
    const omittedReasons = Object.fromEntries(Object.entries(value.omittedReasons ?? {})
      .filter(([code, count]) => /^[a-z][a-z0-9_]{0,63}$/.test(code) && Number.isSafeInteger(count) && count >= 0));
    const images = value.images ?? [];
    return { coverage: value.coverage, omittedUnits: Number.isSafeInteger(value.omittedUnits) ? value.omittedUnits : null,
      omittedReasons, imageCount: Number.isSafeInteger(value.imageCount) ? value.imageCount : null,
      unreadImageCount: images.filter(image => image.captureStatus !== 'captured' || !image.parts?.length).length,
      ...(value.scopeCapture ? { scopeCaptureResolvedUnits: value.scopeCapture.resolvedUnits } : {}) };
  } catch { return null; }
}
export function fatalTransition(previous, code, now = new Date()) {
  if (!/^[A-Z][A-Z0-9_]{2,100}$/.test(code ?? '') || ['PIPELINE_TIME_LIMIT', 'PIPELINE_SYNC_RESERVE'].includes(code))
    return { streak: null, notify: false };
  const streak = previous?.code === code ? { ...previous, count: previous.count + 1 }
    : { code, count: 1, firstAt: now.toISOString(), key: randomUUID(), notified: false };
  const notifyAfter = code === 'STAGING_CAPACITY' ? 2 : 3;
  const notify = streak.count >= notifyAfter && !streak.notified;
  return { streak: { ...streak, notified: streak.notified || notify }, notify };
}
// Technical holds remain pending. Delay repeated reading/evaluation failures so
// they cannot consume every hourly article slot ahead of untouched candidates.
export function retryDue(entry, now = new Date()) {
  if (entry?.processingBlocker?.status === 'NEEDS_FIX') return false;
  const date = Date.parse(entry?.processingBlocker?.retryAfter);
  return entry?.processingBlocker?.status !== 'OPEN' || !Number.isFinite(date) || now.getTime() >= date;
}
export function repeatedFailureRetryAfter(blocker) {
  if (blocker?.status !== 'OPEN' || !Number.isSafeInteger(blocker.failureCount) || blocker.failureCount < 2
    || !/^(?:STAGE|EVALUATE|RUN):[A-Z][A-Z0-9_]+$/.test(blocker.evidence ?? '')) return null;
  const observed = Date.parse(blocker.observedAt);
  if (!Number.isFinite(observed)) return null;
  const retryAt = new Date(observed + 6 * 3600_000).toISOString();
  return !Number.isFinite(Date.parse(blocker.retryAfter)) || Date.parse(blocker.retryAfter) < Date.parse(retryAt)
    ? retryAt : null;
}
export function technicalRetry(previous, { step, code, now = new Date() }) {
  const retryable = ['STAGE', 'EVALUATE'].includes(step) || step === 'RUN' && code === 'PROCESS_INTERRUPTED';
  if (!retryable || fatalCodes.has(code) || /RUN_LEASE|PIPELINE_TIME_LIMIT|PIPELINE_SYNC_RESERVE|STAGING_CAPACITY/.test(code)) return {};
  const evidence = `${step}:${code}`;
  const previousCount = previous?.status === 'OPEN' && previous.evidence === evidence ? previous.failureCount : 0;
  const failureCount = Number.isSafeInteger(previousCount) && previousCount > 0
    ? Math.min(previousCount + 1, requiredFixFailureLimit) : 1;
  if (failureCount >= requiredFixFailureLimit) return { failureCount, needsFix: true };
  // Delay repeated failures behind fresh work, then stop automatic retries at
  // the required-fix threshold. A successful save resolves the blocker.
  const delayHours = failureCount === 1 ? 1 : Math.min(24, 6 * (2 ** Math.min(failureCount - 2, 2)));
  const delayMs = delayHours * 3600_000;
  return { failureCount, retryAfter: new Date(now.getTime() + delayMs).toISOString() };
}
export function estimateNextArticleReserveMs(recentDurations = []) {
  const recent = recentDurations.filter(value => Number.isFinite(value) && value > 0).slice(-3);
  return recent.length ? Math.min(maxArticleLookaheadMs, Math.max(...recent)) : maxArticleLookaheadMs;
}
export function estimateSyncReserveMs(count, samples = [], minimumMs = 180_000, maximumMs = 600_000) {
  if (!Number.isSafeInteger(count) || count < 0 || !Number.isFinite(minimumMs) || minimumMs < 1
    || !Number.isFinite(maximumMs) || maximumMs < minimumMs)
    throw pipelineError('INVALID_SYNC_RESERVE_INPUT');
  // Single-item batches contain fixed command/network delay and are not a good
  // per-article rate. Timed-out batches are incomplete measurements. Use the
  // median rate from completed multi-item batches, then cap the reserve so the
  // pipeline always leaves room for new work and the final sync.
  const rates = samples.filter(sample => Number.isFinite(sample.elapsedMs) && sample.elapsedMs > 0
    && Number.isSafeInteger(sample.count) && sample.count >= minimumSyncRateSampleCount && !sample.timeLimited)
    .map(sample => sample.elapsedMs / sample.count).sort((a, b) => a - b);
  const middle = Math.floor(rates.length / 2);
  const medianRate = rates.length ? rates.length % 2
    ? rates[middle] : (rates[middle - 1] + rates[middle]) / 2 : null;
  const projected = medianRate === null ? minimumMs
    : Math.ceil(medianRate * syncSafetyFactor * count + syncCommandOverheadMs);
  return Math.min(maximumMs, Math.max(minimumMs, projected));
}
async function recentTimingHistory(runtimeDir) {
  const names = await readdir(join(runtimeDir, 'runs')).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const runNames = names.filter(name => /^[a-f0-9-]{36}\.json$/.test(name));
  const runs = (await mapWithConcurrency(runNames, 8, async name => {
    try { return await readJSON(join(runtimeDir, 'runs', name)); } catch { return null; }
  })).filter(Boolean).sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt))).slice(-24);
  const articleDurations = runs.flatMap(run => (run.articles ?? [])
    .filter(article => !article.resumedSync)
    .map(article => {
      const steps = ['stageMs', 'evaluateMs', 'saveMs'].map(key => article.steps?.[key]).filter(value => Number.isFinite(value) && value > 0);
      return steps.length ? steps.reduce((sum, value) => sum + value, 0) : article.elapsedMs;
    }).filter(value => Number.isFinite(value) && value > 0));
  const syncSamples = runs.flatMap(run => run.syncBatches ?? (run.syncBatch ? [run.syncBatch] : []))
    .filter(batch => batch?.status === 'synced' && !batch.failure
      && Number.isSafeInteger(batch.count ?? batch.ids?.length) && (batch.count ?? batch.ids?.length) > 0
      && Number.isFinite(batch.elapsedMs) && batch.elapsedMs > 0)
    .map(batch => ({ count: batch.count ?? batch.ids.length, elapsedMs: batch.elapsedMs,
      timeLimited: batch.failure === 'PIPELINE_TIME_LIMIT' }));
  return { articleDurations, syncSamples };
}
export async function retryStep(action, { attempts = 2, check = async () => {}, stopCodes = new Set() } = {}) {
  for (let attempt = 1; ; attempt++) {
    await check();
    try { return await action(attempt); }
    catch (error) {
      const code = safeFailure(error);
      if (fatalCodes.has(code) || stopCodes.has(code) || /RUN_LEASE|PIPELINE_TIME_LIMIT|PIPELINE_SYNC_RESERVE/.test(code) || attempt >= attempts)
        throw Object.assign(pipelineError(code), { attempts: attempt, ...(error.readerStage ? { readerStage: error.readerStage } : {}) });
    }
  }
}

// Remove only data explicitly tagged by a run recorded in this manager's journal.
// Manual stages and unfamiliar directories are left for their owner to inspect.
export async function cleanOwnedStages(cwd, runIds) {
  const root = join(cwd, '.codex-runtime/staging'), owned = new Set(runIds.filter(id => uuid.test(id)));
  let names; try { names = await readdir(root); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  for (const name of names) {
    if (!/^(?:[a-f0-9]{64}|\.[a-f0-9]{64}(?:\.lock|-[a-zA-Z0-9_-]+))$/.test(name)) continue;
    const path = join(root, name);
    for (const file of ['article.json', 'failure.json', '.pipeline-owner.json', 'owner.json']) {
      const marker = await readJSON(join(path, file)).catch(() => null);
      if (owned.has(marker?.pipelineRunId)) { await rm(path, { recursive: true, force: true }); break; }
    }
  }
}
export async function quarantineStaleManualStages(cwd, now = new Date()) {
  const root = join(cwd, '.codex-runtime/staging'), quarantine = join(cwd, '.codex-runtime/staging-quarantine');
  const names = await readdir(root).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const moved = [];
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const directory = join(root, name);
    let directoryInfo;
    try { directoryInfo = await lstat(directory); } catch { continue; }
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) continue;
    const articlePath = join(directory, 'article.json');
    let articleInfo, article;
    try {
      articleInfo = await lstat(articlePath);
      if (!articleInfo.isFile()) continue;
      article = await readJSON(articlePath);
    } catch { continue; }
    if (!article || typeof article !== 'object') continue;

    // Never move a P3-owned stage or a stage protected by an active writer lock.
    const owner = await readJSON(join(directory, '.pipeline-owner.json')).catch(() => null);
    if (article.pipelineRunId || owner?.pipelineRunId) continue;
    try { await lstat(join(root, `.${name}.lock`)); continue; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }

    const stagedAt = Date.parse(article.stagedAt);
    const newestEvidence = Math.max(articleInfo.mtimeMs, Number.isFinite(stagedAt) ? stagedAt : 0);
    if (now.getTime() - newestEvidence < 24 * 3600_000) continue;

    await mkdir(quarantine, { recursive: true, mode: 0o700 });
    const stamp = now.toISOString().replace(/[:.]/g, '-');
    const destination = join(quarantine, `${stamp}-${name}-${randomUUID()}`);
    await rename(directory, destination);
    moved.push({ name, path: destination });
  }
  return moved;
}
async function assertStageCapacity(cwd) {
  const root = join(cwd, '.codex-runtime/staging');
  const names = await readdir(root).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  for (const name of names) {
    if (await readJSON(join(root, name, 'article.json')).catch(() => null)) throw pipelineError('STAGING_CAPACITY');
    if (name.endsWith('.lock')) throw pipelineError('STAGING_CAPACITY');
  }
}
async function refreshedQueue(cwd, now) {
  const base = join(cwd, '.app-data'), path = join(base, 'discovery/evaluation-queue.json');
  const previous = await readJSON(path, { items: [] }), discovery = await readJSON(join(base, 'discovery/state.json'));
  const reports = await listReports(base);
  return refreshEvaluationQueue(previous, discovery?.latest, reports, now.toISOString(), {
    reportStates: await loadReportStates(reports, base), batches: await listBatches(base),
  });
}

export function previousNightClamshellSleepTimes(log, { day, through = new Date() }) {
  const dayStart = Date.parse(`${day}T00:00:00+09:00`);
  if (!Number.isFinite(dayStart)) return [];
  const from = dayStart - 6 * 3600_000; // Previous day at 18:00 JST.
  const end = through instanceof Date ? through.getTime() : Date.parse(through);
  if (!Number.isFinite(end)) return [];
  const events = new Map();
  for (const line of String(log ?? '').split(/\r?\n/)) {
    if (!/Entering Sleep state due to ['"]Clamshell Sleep['"]/i.test(line)) continue;
    const stamp = line.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{4})/);
    if (!stamp) continue;
    const offset = `${stamp[3].slice(0, 3)}:${stamp[3].slice(3)}`;
    const time = Date.parse(`${stamp[1]}T${stamp[2]}${offset}`);
    if (time < from || time > end) continue;
    events.set(Math.floor(time / 60_000), stamp[2].slice(0, 5));
  }
  return [...events.entries()].sort(([left], [right]) => left - right).map(([, hhmm]) => hhmm);
}

async function readPmsetLog() {
  if (!pmsetLogPromise) pmsetLogPromise = (async () => {
    const filter = `${pmsetCommand} -g log | /usr/bin/grep -F \"Entering Sleep state due to 'Clamshell Sleep'\"`;
    const result = await runCommand({ executable: '/bin/sh', args: ['-c', filter], timeoutMs: 30_000,
      maxBytes: 1024 * 1024 });
    const noMatches = result.code === 1 && !result.stderr;
    if (result.code !== 0 && !noMatches || result.timedOut || result.outputLimit || result.aborted)
      throw Object.assign(new Error('PMSET_LOG_UNAVAILABLE'), { code: 'PMSET_LOG_UNAVAILABLE' });
    return result.stdout;
  })();
  try { return await pmsetLogPromise; }
  catch (error) { pmsetLogPromise = undefined; throw error; }
}

export async function prepareMorning({ cwd, now = new Date(), persist = atomicJSON, sleepLogReader = readPmsetLog }) {
  const localHour = new Date(now.getTime() + 9 * 3600_000).getUTCHours();
  if (localHour < 6) return { status: 'before_06' };
  const day = tokyoDay(now), directory = join(cwd, '.codex-runtime/pipeline/morning');
  const receipt = join(directory, `${day}.json`);
  if (await readJSON(receipt)) return { status: 'already_prepared' };
  const base = join(cwd, '.app-data'), date = new Date(now.getTime() - 24 * 3600_000 + 9 * 3600_000).toISOString().slice(0, 10);
  const batch = await readBatch(date, base);
  const queue = await readJSON(join(base, 'discovery/evaluation-queue.json'), { items: [] });
  const states = await loadReportStates(await listReports(base), base);
  const snapshot = batch ?? { observedAt: null, sources: [], new: {}, popular: {}, coverage: {} };
  const status = buildMorningStatus({ discovery: snapshot, queue, reportStates: states, now });
  const complete = [...new Set(queue.items.filter(e => states.has(e.reportId)
    && evaluationCompletion(states.get(e.reportId).report, states.get(e.reportId)).complete).map(e => e.reportId))];
  const manifest = await readJSON(join(cwd, '.codex-runtime/cloudflare/sync-manifest.json'), {});
  const unverified = await unverifiedIds(complete, manifest, cwd);
  const runtime = join(cwd, '.codex-runtime/pipeline');
  const yesterdayStart = Date.parse(`${day}T00:00:00+09:00`) - 24 * 3600_000;
  const health = pipelineHealthStatus({
    schedule: await readJSON(join(runtime, 'schedule.json')),
    latest: await readJSON(join(runtime, 'latest-run.json')),
    lastVerifiedAt: manifest._lastVerifiedAt,
    interruptedRuns: await listInterruptedRuns(runtime, { from: yesterdayStart, through: now.getTime() }),
    now,
  });
  let sleepTimes = [], sleepReadFailed = false;
  if (process.platform !== 'win32') {
    try { sleepTimes = previousNightClamshellSleepTimes(await sleepLogReader(), { day, through: now }); }
    catch { sleepReadFailed = true; }
  }
  const monitorIssues = [...health.issues, ...(sleepReadFailed ? ['pmset -g log を確認できませんでした。'] : [])];
  const sleepLine = sleepTimes.length ? `ふたが閉じられてスリープ（${sleepTimes.join('、')}）` : '';
  const healthLine = monitorIssues.length || sleepLine
    ? `\n\n実行監視${monitorIssues.length ? '：異常' : ''}\n${[...monitorIssues, sleepLine].filter(Boolean).join('\n')}` : '';
  const fatal = (await readJSON(join(runtime, 'state.json'), {}))?.fatal;
  const capacityStopLine = fatal?.code === 'STAGING_CAPACITY' && fatal.count >= 2
    ? `\n\n処理停止：STAGING_CAPACITY が${fatal.count}起動連続しています。P3用stagingの容量を確認してください。` : '';
  const wranglerLoginLine = fatal?.code === 'AUTHENTICATION' && fatal.failureSource === 'D1_SYNC'
    ? '\n\nD1同期：Cloudflare Wranglerの認証エラーです。npx wrangler login が必要です。ログイン後、次の毎時起動で再同期します。' : '';
  const usageSummary = formatUsageLimitSummary(await usageLimitSummary({ runsDir: join(runtime, 'runs'), now }));
  const body = `記事評価 ${day} 朝の報告\n対象バッチ：${date}${batch ? '' : '（未取得）'}\n\n${formatMorningStatus(status)}\n`
    + `${healthLine}${capacityStopLine}${wranglerLoginLine}\n`
    + `${usageSummary}\n`
    + `保存済み完成評価（キュー全体）：${complete.length}件／D1内容照合済み：${complete.length - unverified.length}件／未照合：${unverified.length}件\n`
    + '上限到達による終了は中断点です。未評価・未同期は毎時の起動で継続します。';
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, `${day}.md`), body + '\n', { mode: 0o600 });
  await enqueueNotification({ cwd, now, id: `morning-${day}`, kind: 'morning', body });
  await persist(receipt, { day, batchDate: date, preparedAt: now.toISOString(), notificationId: `morning-${day}` });
  return { status: 'prepared', day };
}

export async function refreshMorningUsageReport({ cwd, now = new Date() }) {
  const day = tokyoDay(now), directory = join(cwd, '.codex-runtime/pipeline/morning');
  if (!await readJSON(join(directory, `${day}.json`))) return { status: 'not_prepared' };
  const reportPath = join(directory, `${day}.md`);
  const body = await readFile(reportPath, 'utf8');
  const startMarker = 'USAGE_LIMIT（直近24時間）', endMarker = '保存済み完成評価（キュー全体）：';
  const start = body.indexOf(startMarker), end = body.indexOf(endMarker, start);
  if (start < 0 || end < 0) return { status: 'not_refreshable' };
  const summary = formatUsageLimitSummary(await usageLimitSummary({ runsDir: join(cwd, '.codex-runtime/pipeline/runs'), now }));
  const dispatch = await readJSON(join(cwd, '.codex-runtime/pipeline/notification-dispatch', `${day}.json`));
  const failures = Array.isArray(dispatch?.attempts) ? dispatch.attempts.filter(attempt => attempt?.status === 'failed') : [];
  if (!failures.length && dispatch?.status === 'failed') failures.push({
    startedAt: dispatch.failedAt, failureReason: dispatch.failureReason ?? dispatch.failure,
  });
  const deliveryLine = failures.length
    ? `通知配信状況：未配信。${failures.map(attempt => {
      const time = Date.parse(attempt.startedAt ?? attempt.failedAt);
      const at = Number.isFinite(time) ? new Date(time).toLocaleTimeString('ja-JP', {
        timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit', hour12: false,
      }) : '時刻不明';
      return `${at} ${attempt.failureReason ?? '配信処理に失敗'}`;
    }).join('／')}。次の配信機会に再試行します。`
    : '';
  const prefix = body.slice(0, start).split('\n').filter(line => !line.startsWith('通知配信状況：')).join('\n');
  const refreshedBody = `${prefix}${deliveryLine ? `${prefix.endsWith('\n') ? '' : '\n'}${deliveryLine}\n\n` : ''}${summary}\n${body.slice(end)}`;
  const result = await refreshPendingMorningNotification({ cwd, id: `morning-${day}`, body: refreshedBody.trimEnd() });
  if (!result.updated) return { status: 'already_prepared', notificationStatus: result.notification?.status ?? 'missing' };
  await writeFile(reportPath, refreshedBody, { mode: 0o600 });
  return { status: 'refreshed', day };
}

export async function runPipeline({ cwd = process.cwd(), once = false, maxArticles, stopAfterSynced,
  config, runner = runCommand, evaluator = evaluateStaged, saver = saveEvaluated, clock = () => new Date() } = {}) {
  cwd = await realpath(cwd); config ??= await loadPipelineConfig(cwd);
  maxArticles ??= config.maxArticles;
  if (!Number.isInteger(maxArticles) || maxArticles < 1 || maxArticles > config.maxArticles
    || stopAfterSynced !== undefined && (!Number.isInteger(stopAfterSynced) || stopAfterSynced < 1 || stopAfterSynced > maxArticles))
    throw pipelineError('INVALID_RUN_LIMITS');
  const runtime = join(cwd, '.codex-runtime/pipeline'), base = join(cwd, '.app-data');
  const schedule = await readJSON(join(runtime, 'schedule.json'));
  if (!once && (!schedule?.enabledFrom || !Number.isFinite(Date.parse(schedule.enabledFrom))
    || clock().getTime() < Date.parse(schedule.enabledFrom))) return { status: 'skipped', reason: 'NOT_ENABLED_YET' };
  const acquired = await runLease('acquire', { owner: config.workerOwner, exclusive: true, baseDir: base, now: clock() });
  if (!acquired.acquired) return { status: 'skipped', reason: 'OTHER_RUN_ACTIVE' };
  const statePath = join(runtime, 'state.json'), queuePath = join(base, 'discovery/evaluation-queue.json');
  const localHour = new Date(clock().getTime() + 9 * 3600_000).getUTCHours();
  if (localHour >= 7 && localHour <= 22) {
    try {
      const state = await readJSON(statePath, { pendingSync: {}, active: null, deferredSaves: {} });
      const queue = await readJSON(queuePath, { items: [] });
      const pendingCount = (queue.items ?? []).filter(item => ['pending', 'needs_review'].includes(item.status)).length;
      const pendingSyncCount = Object.keys(state.pendingSync ?? {}).length;
      const recoveryCount = (state.active ? 1 : 0) + Object.keys(state.deferredSaves ?? {}).length;
      if (!pendingCount && !pendingSyncCount && !recoveryCount) {
        await runLease('release', { owner: config.workerOwner, leaseId: acquired.lease.leaseId, baseDir: base, now: clock() });
        return { status: 'skipped', reason: 'DAYTIME_IDLE', pendingCount, pendingSyncCount };
      }
    } catch (error) {
      await runLease('release', { owner: config.workerOwner, leaseId: acquired.lease.leaseId, baseDir: base, now: clock() }).catch(() => {});
      throw error;
    }
  }
  const runId = randomUUID(), startedAt = clock(), deadline = startedAt.getTime() + config.maxRunMs;
  let flushing = false, articleInProgress = false, activeArticle = null, timingHistory = { articleDurations: [], syncSamples: [] };
  const syncReserveMaxMs = Math.max(1, Math.floor(config.maxRunMs / 10));
  const reserveFloorMs = Math.min(config.syncReserveMs ?? 180_000, syncReserveMaxMs);
  const articleLookaheadMs = Math.min(maxArticleLookaheadMs, Math.max(1, config.maxRunMs / 10));
  const env = { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`,
    ARTICLE_CAPTURE_PUBLIC_SCOPE: '1',
    ARTICLE_PIPELINE_RUN_ID: runId, ARTICLE_PIPELINE_LEASE: JSON.stringify({ owner: config.workerOwner, leaseId: acquired.lease.leaseId }) };
  const controller = new AbortController();
  let heartbeatFailure, heartbeatWork = Promise.resolve();
  const checkLease = () => assertPipelineLease({ cwd, env, now: clock().getTime() });
  const check = async () => {
    if (heartbeatFailure) throw heartbeatFailure;
    await checkLease();
    if (clock().getTime() >= deadline || controller.signal.aborted) throw pipelineError('PIPELINE_TIME_LIMIT');
    if (!flushing && clock().getTime() >= workDeadline()) throw pipelineError('PIPELINE_SYNC_RESERVE');
  };
  const heartbeat = () => heartbeatWork = heartbeatWork.then(async () => {
    try { await runLease('heartbeat', { owner: config.workerOwner, leaseId: acquired.lease.leaseId, baseDir: base, now: clock() }); }
    catch (error) { heartbeatFailure = error; controller.abort(); }
  });
  const interval = setInterval(heartbeat, config.heartbeatMs);
  const timer = setTimeout(() => controller.abort(), config.maxRunMs);
  const persist = async (path, value) => { await checkLease(); await atomicJSON(path, value); };
  let state, queue, recoveredActive = null, exitCode = null;
  const run = { version: 1, runId, leaseId: acquired.lease.leaseId, startedAt: startedAt.toISOString(),
    model: config.model, articles: [], steps: [], status: 'running' };
  const selected = new Set();
  const workDeadline = () => {
    const syncCount = Object.keys(state?.pendingSync ?? {}).length + 1;
    const syncReserve = estimateSyncReserveMs(syncCount, timingHistory.syncSamples, reserveFloorMs, syncReserveMaxMs);
    const recentArticles = [...timingHistory.articleDurations, ...run.articles.filter(article => !article.resumedSync)
      .map(article => ['stageMs', 'evaluateMs', 'saveMs'].map(key => article.steps?.[key])
        .filter(value => Number.isFinite(value) && value > 0).reduce((sum, value) => sum + value, 0))];
    const articleHeadroom = articleInProgress ? 0
      : Math.min(articleLookaheadMs, estimateNextArticleReserveMs(recentArticles));
    return deadline - syncReserve - articleHeadroom;
  };
  const log = async () => { await persist(join(runtime, 'runs', `${runId}.json`), run); await persist(join(runtime, 'latest-run.json'), run); };
  const saveState = () => persist(statePath, state);
  const restoreArticleProgress = () => activeArticle
    ? { step: 'ARTICLE_PROGRESS', startedAt: clock().toISOString(), site: activeArticle.site, url: activeArticle.url }
    : null;
  const recordStep = async (step, action, metadata = {}) => {
    const parentStep = run.activeStep;
    const startedAt = clock().toISOString(), event = { step, status: 'running', startedAt, ...metadata };
    run.steps.push(event);
    run.activeStep = { step, startedAt, ...metadata };
    await log();
    try {
      const result = await action(event);
      event.status = 'finished'; event.endedAt = clock().toISOString(); event.elapsedMs = Math.max(0, clock() - new Date(startedAt));
      run.activeStep = parentStep?.step === 'ARTICLE_PROGRESS' ? restoreArticleProgress() : parentStep ?? restoreArticleProgress();
      await log();
      return result;
    } catch (error) {
      event.status = 'failed'; event.endedAt = clock().toISOString(); event.elapsedMs = Math.max(0, clock() - new Date(startedAt));
      event.failureCode = safeFailure(error);
      run.activeStep = parentStep?.step === 'ARTICLE_PROGRESS' ? restoreArticleProgress() : parentStep ?? restoreArticleProgress();
      await log().catch(() => {});
      throw error;
    }
  };
  const supervised = async options => {
    await check();
    const remaining = (flushing ? deadline : workDeadline()) - clock().getTime();
    const result = await runner({ ...options, cwd, env, signal: controller.signal,
      terminationGraceMs: options.terminationGraceMs ?? (options.args?.[0]?.endsWith('/stage-public-candidate.mjs') ? 15_000 : 2_000),
      onSpawn: pid => { if (Number.isSafeInteger(pid)) { run.activeStep && (run.activeStep.childPid = pid); process.send?.({ type: 'pipeline-child', pid, runId }); } },
      onExit: pid => { process.send?.({ type: 'pipeline-child-exit', pid, runId }); },
      timeoutMs: Math.max(1, Math.min(options.timeoutMs ?? 600_000, remaining)) });
    if (heartbeatFailure) throw heartbeatFailure;
    if (controller.signal.aborted || result.aborted) throw pipelineError('PIPELINE_TIME_LIMIT');
    if (!flushing && (clock().getTime() >= workDeadline() || result.timedOut && remaining <= (options.timeoutMs ?? 600_000)))
      throw pipelineError('PIPELINE_SYNC_RESERVE');
    return result;
  };
  const command = async (step, script, args = [], timeoutMs = 600_000) => {
    return recordStep(step, async event => {
      const result = await supervised({ executable: process.execPath, args: [join(cwd, 'scripts', script), ...args], timeoutMs });
      event.exitCode = result.code; event.timedOut = Boolean(result.timedOut);
      if (result.code !== 0 || result.timedOut || result.outputLimit) {
        // Structured command errors and error streams only; never article/model text.
        const failure = structuredFailure(result);
        if (failure?.diagnostics) event.diagnostics = failure.diagnostics;
        const readerStage = failure?.reason?.stage ?? failure?.stage;
        throw pipelineError(commandFailure(result, step), step === 'STAGE'
          && /^(?:browser_launch|context_setup|navigation|body_wait|boundary_wait|scope_validation|image_capture|visible_scope_capture)$/.test(readerStage ?? '')
          ? { readerStage } : {});
      }
      return result;
    }, { ...(activeArticle ? { site: activeArticle.site, url: activeArticle.url } : {}) });
  };
  const sync = async ids => retryStep(async () => {
    await command('SYNC', 'sync-cloudflare.mjs', ids.map(id => `--force-report=${id}`));
    const result = await command('VERIFY', 'verify-pipeline-sync.mjs', ids.map(id => `--id=${id}`));
    let verified; try { verified = JSON.parse(result.stdout.trim().split('\n').at(-1)); } catch { throw pipelineError('SYNC_INVALID_RESPONSE'); }
    if (verified.status !== 'verified' || verified.count !== ids.length || ids.some(id => !/^[a-f0-9]{64}$/.test(verified.fingerprints?.[id] ?? '')))
      throw pipelineError('SYNC_CONTENT_UNCONFIRMED');
    return verified;
  }, { check });
  const checkpoint = reason => executionStatus('checkpoint', { baseDir: base, now: clock(), reason });
  const flushSync = async () => {
    if (!state) return;
    const parentStep = run.activeStep;
    queue ??= await readJSON(join(base, 'discovery/evaluation-queue.json'), { items: [] });
    const ids = Object.keys(state.pendingSync);
    for (const id of ids) if (!run.articles.some(a => a.id === id && a.localSaved)) {
      const receipt = state.pendingSync[id];
      if (receipt.url) selected.add(receipt.url);
      run.articles.push({ ...receipt, id, startedAt: receipt.startedAt ?? clock().toISOString(),
        steps: structuredClone(receipt.steps ?? {}),
        status: 'saved', localSaved: true, resumedSync: true, elapsedMs: receipt.elapsedMs ?? 0 });
    }
    const syncStartedAt = clock().toISOString();
    const batch = { ids, count: ids.length, startedAt: syncStartedAt,
      remainingBudgetMs: deadline - clock().getTime(), status: 'running' };
    batch.reservedMs = estimateSyncReserveMs(ids.length, timingHistory.syncSamples, reserveFloorMs, syncReserveMaxMs);
    if (ids.length || !run.syncBatch) run.syncBatch = batch;
    (run.syncBatches ??= []).push(batch);
    const syncEvent = { step: 'SYNC_BATCH', status: 'running', startedAt: syncStartedAt, count: ids.length };
    run.steps.push(syncEvent); run.activeStep = { step: syncEvent.step, startedAt: syncStartedAt, count: ids.length };
    await log();
    const start = clock();
    const firstStep = run.steps.length;
    const recordPhaseTimes = () => {
      const steps = run.steps.slice(firstStep);
      batch.steps = {
        syncMs: steps.filter(step => step.step === 'SYNC').reduce((sum, step) => sum + step.elapsedMs, 0),
        verifyMs: steps.filter(step => step.step === 'VERIFY').reduce((sum, step) => sum + step.elapsedMs, 0),
      };
    };
    try {
      // Publish discovery/queue state even when no article was processed.
      const verified = { fingerprints: {} };
      if (ids.length) {
        // The CLI accepts up to 1,000 IDs per call. Large recovered backlogs
        // still belong to this one final sync phase and must not be stranded.
        for (let offset = 0; offset < ids.length; offset += 1000) {
          const part = await sync(ids.slice(offset, offset + 1000));
          Object.assign(verified.fingerprints, part.fingerprints);
        }
      } else await retryStep(async () => {
        await command('SYNC', 'sync-cloudflare.mjs'); return { fingerprints: {} };
      }, { check });
      const states = await loadReportStates(await listReports(base), base);
      recordPhaseTimes();
      for (const article of run.articles.filter(a => a.localSaved && ids.includes(a.id))) {
        const saved = states.get(article.id);
        article.publicComplete = Boolean(saved && evaluationCompletion(saved.report, saved).complete);
        article.fingerprint = verified.fingerprints[article.id]; article.status = 'synced';
        if (ids.length) {
          article.steps.syncMs = Math.round(batch.steps.syncMs / ids.length);
          article.steps.verifyMs = Math.round(batch.steps.verifyMs / ids.length);
          article.syncTimeAllocation = 'equal_share_of_final_batch';
          article.elapsedMs = (article.elapsedMs ?? 0) + article.steps.syncMs + article.steps.verifyMs;
        }
        if (state.pendingSync[article.id]) state.pendingSync[article.id].publicComplete = article.publicComplete;
        const entry = queue.items.find(e => e.url === article.url);
        if (entry?.processingBlocker) entry.processingBlocker.status = 'RESOLVED';
      }
      for (const id of ids) delete state.pendingSync[id];
      await saveState();
      batch.status = 'synced'; batch.count = ids.length;
    } catch (error) {
      recordPhaseTimes();
      const code = safeFailure(error); batch.status = 'held'; batch.failure = code;
      for (const article of run.articles.filter(a => a.localSaved && ids.includes(a.id))) {
        article.status = 'held'; article.failure = { step: 'SYNC', code, attempts: error.attempts ?? 1 };
      }
      throw error;
    } finally {
      batch.elapsedMs = clock() - start; batch.endedAt = clock().toISOString();
      syncEvent.status = batch.status === 'synced' ? 'finished' : 'failed';
      syncEvent.endedAt = batch.endedAt; syncEvent.elapsedMs = batch.elapsedMs;
      if (batch.failure) syncEvent.failureCode = batch.failure;
      run.activeStep = parentStep ?? restoreArticleProgress(); await log().catch(() => {});
    }
  };
  try {
    await mkdir(join(runtime, 'runs'), { recursive: true, mode: 0o700 });
    await recordStep('INITIALIZE', async () => {
      timingHistory = await recentTimingHistory(runtime);
      state = await readJSON(statePath, { version: 1, pendingSync: {}, ownedRuns: [], active: null, fatal: null });
      if (state.version !== 1 || !state.pendingSync || !Array.isArray(state.ownedRuns)) throw pipelineError('PIPELINE_STATE_INVALID');
      state.deferredSaves ??= {};
    });
    run.interruptedRuns = await recordStep('RECOVER_INTERRUPTED_RUNS', () =>
      closeInterruptedRuns({ runtimeDir: runtime, now: clock(), currentRunId: runId, persist }));
    const interruptedIds = new Set(run.interruptedRuns.map(item => item.runId));
    const activeRunId = state.active?.runId;
    const interruptedRunPath = activeRunId ? join(runtime, 'runs', `${activeRunId}.json`) : null;
    let interruptedRun = interruptedRunPath ? await readJSON(interruptedRunPath) : null;
    let interruptedRunWritePath = interruptedRunPath;
    if (!interruptedRun && activeRunId) {
      const latestPath = join(runtime, 'latest-run.json'), latestRun = await readJSON(latestPath);
      if (latestRun?.runId === activeRunId) { interruptedRun = latestRun; interruptedRunWritePath = latestPath; }
    }
    if (state.active?.runId && (interruptedIds.has(state.active.runId) || interruptedRun?.status === 'interrupted')) {
      recoveredActive = structuredClone(state.active);
      if (interruptedRun) {
        const priorArticle = interruptedRun.articles?.find(article => article.url === recoveredActive.url);
        const heldArticle = { site: recoveredActive.site, url: recoveredActive.url, startedAt: priorArticle?.startedAt
            ?? interruptedRun.startedAt, steps: priorArticle?.steps ?? {}, status: 'held', holdReason: '前回の実行中断',
          failure: { step: String(recoveredActive.phase ?? 'stage').toUpperCase(), code: 'PREVIOUS_RUN_INTERRUPTED',
            reason: '前回の実行中断' } };
        if (priorArticle) Object.assign(priorArticle, heldArticle);
        else (interruptedRun.articles ??= []).push(heldArticle);
        interruptedRun.interruptedArticle = { site: recoveredActive.site, url: recoveredActive.url,
          reason: '前回の実行中断' };
        await persist(interruptedRunWritePath, interruptedRun);
        const latestPath = join(runtime, 'latest-run.json'), latestRun = await readJSON(latestPath);
        if (latestRun?.runId === recoveredActive.runId && latestPath !== interruptedRunWritePath)
          await persist(latestPath, interruptedRun);
      }
      recoveredActive.consecutiveInterruptions = await countConsecutiveInterruptedArticleRuns(runtime, recoveredActive.url, { excludeRunId: runId });
      if (recoveredActive.phase !== 'save') state.active = null;
      await saveState();
    }
    await recordStep('MORNING_REPORT', () => prepareMorning({ cwd, now: clock(), persist }));
    run.revisionRecovery = await recordStep('REVISION_RECOVERY', () => recoverReportRevisions(base, { check: checkLease }));
    // A previously evaluated input can be saved again safely. A completed save
    // is detected from actual artifacts, including a crash before its receipt.
    await recordStep('RECOVER_ACTIVE_ARTICLE', async () => {
      if (!state.active) {
        const deferred = Object.entries(state.deferredSaves)[0];
        if (deferred) { state.active = deferred[1]; delete state.deferredSaves[deferred[0]]; }
      }
      if (state.active) {
      const active = state.active;
      if (!['brain', 'note', 'tips'].includes(active.site) || articleHash(active.site, active.url) !== active.articleId)
        throw pipelineError('PIPELINE_STATE_INVALID');
      const states = await loadReportStates(await listReports(base), base);
      const saved = [...states.values()].find(s => s.report.article.url === active.url);
      if (active.evaluation && !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(active.evaluation.id)) throw pipelineError('PIPELINE_STATE_INVALID');
      const inputExists = active.evaluation && await readFile(join(cwd, '.codex-runtime/incoming', `${active.evaluation.id}.json`)).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
      if (saved && saved.artifactsComplete && (evaluationCompletion(saved.report, saved).complete || active.evaluation && !inputExists)) {
        state.pendingSync[saved.report.id] = { site: active.site, url: active.url };
        state.active = null;
      } else if (active.evaluation && inputExists) {
        const evaluation = active.evaluation;
        if (!/^[a-z0-9][a-z0-9_-]{0,79}$/.test(evaluation.id)) throw pipelineError('PIPELINE_STATE_INVALID');
        evaluation.inputPath = join(cwd, '.codex-runtime/incoming', `${evaluation.id}.json`);
        evaluation.stagedPath = join(cwd, '.codex-runtime/staging', active.articleId, 'article.json');
        try {
          await saver({ evaluation, cwd, runner: supervised });
          state.pendingSync[evaluation.id] = { site: active.site, url: active.url };
        } catch (error) {
          const code = safeFailure(error);
          if (fatalCodes.has(code) || /RUN_LEASE|PIPELINE_TIME_LIMIT/.test(code)) throw error;
          if (staleSaveInputs.has(code)) await rm(join(cwd, '.codex-runtime/incoming', `${evaluation.id}.json`), { force: true });
          else state.deferredSaves[active.articleId] = active;
          selected.add(active.url);
          run.articles.push({ site: active.site, url: active.url, id: evaluation.id, status: 'held', resumedSave: true,
            failure: { step: 'SAVE', code, attempts: 1 }, elapsedMs: 0 });
        }
        state.active = null;
      } else state.active = null;
      }
      await saveState();
    });
    for (const deferred of Object.values(state.deferredSaves)) selected.add(deferred.url);
    await recordStep('OWNED_STAGE_CLEANUP', async () => {
      await cleanOwnedStages(cwd, state.ownedRuns);
      state.ownedRuns = [runId]; await saveState();
    });
    if (Object.keys(state.pendingSync).length) {
      await recordStep('RECOVER_PENDING_SYNC', async () => {
        flushing = true;
        try { await flushSync(); } finally { flushing = false; }
      });
    }
    await recordStep('CODEX_PREFLIGHT', () => checkWindowsCodexBinary(config.codexBinary));
    await recordStep('EXECUTION_START', () => executionStatus('start', { baseDir: base, now: clock() }));
    await log();
    const { date, batch } = await recordStep('READ_COLLECTION_BATCH', async () => {
      const date = dueBatchDate(clock()); return { date, batch: await readBatch(date, base) };
    });
    if (collectionIncomplete(batch)) {
      try { await command('COLLECT', 'collect-candidates.mjs', [`--batch-date=${date}`, ...(batch ? ['--repair'] : [])], 900_000); }
      catch (error) { if (fatalCodes.has(safeFailure(error)) || /TIME_LIMIT|RUN_LEASE/.test(safeFailure(error))) throw error;
        run.collectionFailure = safeFailure(error); }
    }
    try { await command('PULL', 'pull-review-decisions.mjs'); }
    catch (error) {
      const code = safeFailure(error);
      if (fatalCodes.has(code) || /TIME_LIMIT|RUN_LEASE/.test(code)) throw error;
      run.pullFailure = code;
    }
    const { priorQueue, refreshed } = await recordStep('QUEUE_REFRESH', async () => ({
      priorQueue: await readJSON(join(base, 'discovery/evaluation-queue.json'), { items: [] }),
      refreshed: await refreshedQueue(cwd, clock()),
    }));
    queue = refreshed;
    const plannedUrls = await recordStep('QUEUE_RECONCILIATION', async () => {
    if (recoveredActive) {
      let entry = queue.items.find(item => item.url === recoveredActive.url);
      if (!entry) {
        entry = { site: recoveredActive.site, url: recoveredActive.url, status: 'pending', firstSeenAt: clock().toISOString() };
        queue.items.push(entry);
      }
      const previous = entry.processingBlocker;
      const previousCount = previous?.status === 'OPEN' && previous.evidence === 'RUN:PROCESS_INTERRUPTED'
        && Number.isSafeInteger(previous.failureCount) ? previous.failureCount : 0;
      const failureCount = Math.min(Math.max(previousCount + 1, recoveredActive.consecutiveInterruptions ?? 1, 1), requiredFixFailureLimit);
      const delayHours = failureCount === 1 ? 1 : Math.min(24, 6 * (2 ** Math.min(failureCount - 2, 2)));
      entry.processingBlocker = { code: 'previous_run_interrupted', status: failureCount >= requiredFixFailureLimit ? 'NEEDS_FIX' : 'OPEN',
        source: 'execution_error', evidence: 'RUN:PROCESS_INTERRUPTED', observedAt: clock().toISOString(), failureCount,
        ...(failureCount < requiredFixFailureLimit ? { retryAfter: new Date(clock().getTime() + delayHours * 3600_000).toISOString() } : {}) };
      if (entry.status !== 'evaluated' && entry.status !== 'ineligible') entry.status = 'pending';
      run.interruptedArticleHold = { site: recoveredActive.site, url: recoveredActive.url,
        reason: '前回の実行中断', failureCount, retryAfter: entry.processingBlocker.retryAfter };
      if (recoveredActive.phase !== 'save') selected.add(recoveredActive.url);
    }
    for (const entry of queue.items) {
      markRepeatedFailureNeedsFix(entry);
      const retryAfter = repeatedFailureRetryAfter(entry.processingBlocker);
      if (retryAfter) entry.processingBlocker.retryAfter = retryAfter;
    }
    run.reclassifiedIneligible = queue.items.filter(entry => entry.status === 'ineligible'
      && ['deleted', 'copy_guard_suspected'].includes(entry.ineligibleReason)
      && priorQueue.items.find(old => old.url === entry.url)?.status !== 'ineligible')
      .map(({ site, url, ineligibleReason, ineligibleDetail }) => ({ site, url, reason: ineligibleReason, detail: ineligibleDetail }));
    run.reclassified404 = run.reclassifiedIneligible.filter(entry => entry.reason === 'deleted');
    await persist(join(base, 'discovery/evaluation-queue.json'), queue);
    // Keep this invocation's interleaved ordering. Calling nextPending(..., 1)
    // repeatedly would restart at Brain after every completed article.
    return nextPending({ ...queue, items: queue.items.filter(item => retryDue(item, clock())) }, queue.items.length).map(item => item.url);
    });
    const siteReadFailures = new Map(), pausedSites = new Set();
    while (run.articles.length < maxArticles) {
      await check();
      const item = await recordStep('SELECT_NEXT_ARTICLE', async () => {
        const pending = Object.entries(state.pendingSync).find(([, value]) => !selected.has(value.url));
        let item = pending ? { ...pending[1], reportId: pending[0] }
          : plannedUrls.filter(url => !selected.has(url)).map(url => queue.items.find(e => e.url === url))
            .find(entry => entry && !pausedSites.has(entry.site) && ['pending', 'needs_review'].includes(entry.status));
        if (!item) {
          // Cached manifest values must match the current content, not just an ID.
          const completeIds = queue.items.filter(e => e.status === 'evaluated' && e.reportId).map(e => e.reportId);
          const missing = await unverifiedIds(completeIds, await readJSON(join(cwd, '.codex-runtime/cloudflare/sync-manifest.json'), {}), cwd);
          const entry = queue.items.find(e => missing.includes(e.reportId) && !selected.has(e.url));
          if (entry) { item = entry; state.pendingSync[entry.reportId] = { site: entry.site, url: entry.url }; await saveState(); }
        }
        return item;
      });
      if (!item) break;
      selected.add(item.url);
      const pendingReceipt = item.reportId ? state.pendingSync[item.reportId] : null;
      const article = { site: item.site, url: item.url, startedAt: pendingReceipt?.startedAt ?? clock().toISOString(),
        steps: structuredClone(pendingReceipt?.steps ?? {}),
        ...(pendingReceipt ? { id: item.reportId, localSaved: true, resumedSync: true,
          metrics: pendingReceipt.metrics ?? null, evaluationAttempts: structuredClone(pendingReceipt.evaluationAttempts ?? []),
          elapsedMs: pendingReceipt.elapsedMs ?? 0, publicComplete: pendingReceipt.publicComplete } : {}) };
      run.articles.push(article);
      const articleStartedAt = clock().toISOString();
      activeArticle = { site: item.site, url: item.url, startedAt: articleStartedAt };
      run.activeArticle = { ...activeArticle };
      const articleEvent = { step: 'ARTICLE', status: 'running', startedAt: articleStartedAt, site: item.site, url: item.url };
      run.steps.push(articleEvent); run.activeStep = { step: 'ARTICLE_PROGRESS', startedAt: articleStartedAt, site: item.site, url: item.url };
      await log();
      let step = 'SYNC';
      try {
        let id = item.reportId;
        if (!state.pendingSync[id]) {
          articleInProgress = true;
          step = 'STAGE';
          const hash = articleHash(item.site, item.url);
          await recordStep('STAGE_SETUP', async () => {
            await quarantineStaleManualStages(cwd, clock());
            await assertStageCapacity(cwd);
            state.active = { site: item.site, url: item.url, articleId: hash, runId, phase: 'stage' }; await saveState();
          }, { site: item.site, url: item.url });
          step = 'STAGE'; const stageStart = clock();
          article.stageAttempts = [];
          await retryStep(async attempt => {
            if (attempt > 1) await cleanOwnedStages(cwd, [runId]);
            try {
              const result = await command('STAGE', 'stage-public-candidate.mjs', [item.site, item.url, '--pipeline'], 300_000);
              await recordStep('STAGE_READBACK', async () => {
                const staged = await readJSON(join(cwd, '.codex-runtime/staging', articleHash(item.site, item.url), 'article.json'));
                article.publicRead = publicReadDiagnosticValue(staged);
              }, { site: item.site, url: item.url });
              return result;
            }
            catch (error) { article.stageAttempts.push({ attempt, code: safeFailure(error), ...(error.readerStage ? { readerStage: error.readerStage } : {}) }); throw error; }
          }, { check, stopCodes: new Set(['TIMEOUT', 'READER_TIMEOUT', 'PUBLIC_RENDER_LIMIT']) });
          article.steps.stageMs = clock() - stageStart;
          await recordStep('EVALUATION_PREPARE', async () => { state.active.phase = 'evaluate'; await saveState(); },
            { site: item.site, url: item.url });
          step = 'EVALUATE';
          article.evaluationAttempts = [];
          const evaluationStart = clock();
          let evaluation;
          await recordStep('EVALUATE', async () => {
            evaluation = await retryStep(async attempt => {
              try {
                const result = await evaluator({ stagedPath: join(cwd, '.codex-runtime/staging', hash, 'article.json'),
                  cwd, config, runner: supervised, timeoutMs: Math.min(600_000, deadline - clock()) });
                if (result.metrics) article.evaluationAttempts.push({ attempt, ...result.metrics, observedAt: clock().toISOString() });
                return result;
              } catch (error) {
                article.evaluationAttempts.push({ attempt, ...(error.metrics ?? {}), failureClass: safeFailure(error), observedAt: clock().toISOString() });
                throw error;
              }
            }, { check });
          }, { site: item.site, url: item.url });
          article.steps.evaluateMs = clock() - evaluationStart;
          article.id = evaluation.id; article.metrics = evaluation.metrics ?? null;
          // Store metadata only; reconstructed paths are constrained on recovery.
          await recordStep('SAVE_PREPARE', async () => {
            state.active.evaluation = { ...evaluation }; delete state.active.evaluation.inputPath; delete state.active.evaluation.stagedPath;
            state.active.phase = 'save'; await saveState();
          }, { site: item.site, url: item.url });
          step = 'SAVE'; const saveStart = clock();
          await recordStep('SAVE', async () => {
            await check(); await saver({ evaluation, cwd, runner: supervised });
            article.steps.saveMs = clock() - saveStart;
            id = evaluation.id;
            state.pendingSync[id] = { site: item.site, url: item.url, startedAt: article.startedAt,
              steps: structuredClone(article.steps), elapsedMs: clock() - new Date(article.startedAt),
              metrics: article.metrics, evaluationAttempts: structuredClone(article.evaluationAttempts) };
            state.active = null; await saveState();
          }, { site: item.site, url: item.url });
          articleInProgress = false;
        }
        await recordStep('ARTICLE_RECONCILE', async () => {
          article.id = id; article.status = 'saved'; article.localSaved = true;
          const entry = queue.items.find(e => e.url === item.url);
          if (entry?.processingBlocker) entry.processingBlocker.status = 'RESOLVED';
          const reports = await listReports(base), reportStates = await loadReportStates(reports, base);
          const saved = reportStates.get(id);
          article.publicComplete = Boolean(saved && evaluationCompletion(saved.report, saved).complete);
          queue = refreshEvaluationQueue(queue, (await readJSON(join(base, 'discovery/state.json')))?.latest,
            reports, clock().toISOString(), { reportStates, batches: await listBatches(base) });
        }, { site: item.site, url: item.url });
      } catch (error) {
        const code = safeFailure(error);
        if (step === 'STAGE' && item.site === 'note'
          && ['NOTE_VIEWER_QUERY_CHANGED', 'PUBLIC_PAGE_INITIALIZATION_BLOCKED'].includes(code)) {
          const key = `${item.site}:${code}`;
          const count = (siteReadFailures.get(key) ?? 0) + 1;
          siteReadFailures.set(key, count);
          if (count >= 2) {
            pausedSites.add(item.site);
            (run.siteReadBlockers ??= {})[item.site] = { code, count, action: 'paused_for_run' };
          }
        }
        const entry = queue.items.find(e => e.url === item.url);
        const ineligible = step === 'STAGE' ? {
          HTTP_404: { reason: 'deleted', detail: '記事削除（HTTP 404）' },
          COPY_GUARD_SUSPECTED: { reason: 'copy_guard_suspected', detail: 'コピー防止の疑いを確認したため評価対象外' },
        }[code] : null;
        if (ineligible) {
          if (entry) markArticleIneligible(entry, ineligible.reason, clock().toISOString());
          article.status = 'ineligible'; article.exclusion = { code, ...ineligible, attempts: error.attempts ?? 1 };
        } else if (code === 'PIPELINE_SYNC_RESERVE') {
          article.status = 'deferred'; article.deferReason = 'SYNC_TIME_RESERVED';
        } else {
          article.status = 'held'; article.failure = { step, code, attempts: error.attempts ?? 1,
            ...(error.readerStage ? { readerStage: error.readerStage } : {}) };
        }
        if (entry && article.failure) {
          const retry = technicalRetry(entry.processingBlocker, { step, code, now: clock() });
          const { needsFix, ...retryFields } = retry;
          entry.processingBlocker = { code: fatalCodes.has(code) ? code.toLowerCase() : 'pipeline_error',
            status: needsFix ? 'NEEDS_FIX' : 'OPEN', source: 'execution_error', evidence: `${step}:${code}`, observedAt: clock().toISOString(),
            ...(error.readerStage ? { readerStage: error.readerStage } : {}), ...retryFields };
        }
        if (state.active?.phase === 'save') {
          if (staleSaveInputs.has(code)) await rm(join(cwd, '.codex-runtime/incoming', `${state.active.evaluation.id}.json`), { force: true });
          else state.deferredSaves[state.active.articleId] = state.active;
        }
        state.active = null;
        await saveState();
        if (fatalCodes.has(code) || /RUN_LEASE|PIPELINE_TIME_LIMIT|PIPELINE_SYNC_RESERVE|STAGING_CAPACITY/.test(code)) throw error;
      } finally {
        articleInProgress = false;
        if (!article.resumedSync) article.elapsedMs = clock() - new Date(article.startedAt);
        try {
          await recordStep('ARTICLE_CLEANUP', async () => {
            await checkLease();
            await cleanOwnedStages(cwd, [runId]);
            if (queue) await persist(join(base, 'discovery/evaluation-queue.json'), queue);
          }, { site: item.site, url: item.url });
        } finally {
          article.endedAt = clock().toISOString();
          articleEvent.status = article.failure ? 'held' : 'finished';
          articleEvent.endedAt = article.endedAt; articleEvent.elapsedMs = Math.max(0, clock() - new Date(articleStartedAt));
          if (article.failure?.code) articleEvent.failureCode = article.failure.code;
          activeArticle = null; run.activeArticle = null; run.activeStep = null;
        }
        await log();
      }
      // Stop the manual verification selection at this many complete saved
      // records; the final batch verifies them before returning.
      if (stopAfterSynced && run.articles.filter(a => a.localSaved && a.publicComplete).length >= stopAfterSynced) break;
    }
  } catch (error) {
    exitCode = safeFailure(error); run.finalStatus = 'checkpoint';
    if (exitCode === 'PIPELINE_SYNC_RESERVE') { run.checkpointReason = 'SYNC_TIME_RESERVED'; exitCode = null; }
    else run.failure = exitCode;
    try { await checkLease(); await checkpoint(exitCode ?? run.checkpointReason); } catch { /* another owner is authoritative */ }
  } finally {
    // Keep the heartbeat and hard deadline active during the one final batch.
    flushing = true;
    try {
      await recordStep('FINAL_RECONCILIATION', async () => {
        await check();
        await flushSync();
        if (queue && state) {
          await persist(join(base, 'discovery/evaluation-queue.json'), queue);
          await check();
          const status = await executionStatus('status', { baseDir: base, now: clock() });
          const ids = queue.items.filter(e => e.status === 'evaluated' && e.reportId).map(e => e.reportId);
          const missing = await unverifiedIds(ids, await readJSON(join(cwd, '.codex-runtime/cloudflare/sync-manifest.json'), {}), cwd);
          if (!run.failure && !status.continuationRequired && !collectionIncomplete(await readBatch(dueBatchDate(clock()), base))
            && !Object.keys(state.pendingSync).length && !Object.keys(state.deferredSaves).length && !state.active && !missing.length) {
            await executionStatus('finish', { baseDir: base, now: clock(), reason: '全候補の評価保存とD1内容指紋の照合を完了' }); run.finalStatus = 'finished';
          } else { await checkpoint(run.checkpointReason ?? '記事数上限または処理可能候補の区切り。残件・未同期は次回継続'); run.finalStatus = 'checkpoint'; }
        }
      });
    } catch (error) {
      exitCode = safeFailure(error); run.finalStatus = 'checkpoint'; run.failure = exitCode;
      try { await checkLease(); await checkpoint(exitCode); } catch { /* another owner is authoritative */ }
    }
    clearInterval(interval); clearTimeout(timer); await heartbeatWork;
    const finalizeStartedAt = clock().toISOString();
    const finalizeEvent = { step: 'FINALIZE', status: 'running', startedAt: finalizeStartedAt };
    run.steps.push(finalizeEvent); run.activeStep = { step: 'FINALIZE', startedAt: finalizeStartedAt };
    try {
      await log();
      await checkLease();
      if (state) {
        const repeatedFailure = exitCode ?? run.collectionFailure ?? run.pullFailure
          ?? run.articles.find(article => article.failure)?.failure.code ?? null;
        const transition = fatalTransition(state.fatal, repeatedFailure, clock());
        const d1AuthenticationFailure = repeatedFailure === 'AUTHENTICATION'
          && (run.syncBatches ?? []).some(batch => batch.failure === 'AUTHENTICATION');
        if (repeatedFailure === 'AUTHENTICATION' && transition.streak)
          transition.streak.failureSource = d1AuthenticationFailure ? 'D1_SYNC' : 'OTHER';
        if (transition.notify) await enqueueNotification({ cwd, now: clock(), id: `fatal-${transition.streak.key}`, kind: 'fatal',
          body: `${repeatedFailure === 'STAGING_CAPACITY' ? '処理停止：staging容量エラー' : '記事評価の処理エラー記録'}：${repeatedFailure}が${transition.streak.count}起動連続で発生しました。\n初回：${transition.streak.firstAt}\n最終：${clock().toISOString()}\nこの起動の同期成功：${run.articles.filter(article => article.status === 'synced').length}件。\n${d1AuthenticationFailure ? 'Cloudflare Wranglerの認証エラーです。npx wrangler login が必要です。\nログイン後、次の毎時起動で再同期してください。' : '次の毎時起動で再試行します。記録されたエラーと設定を確認してください。'}` });
        state.fatal = transition.streak; await saveState();
        await cleanOwnedStages(cwd, [runId]);
      }
      run.status = run.finalStatus ?? 'checkpoint';
      run.endedAt = clock().toISOString(); run.elapsedMs = clock() - startedAt;
      run.saved = run.articles.filter(a => a.localSaved).length;
      run.ineligible = run.articles.filter(a => a.status === 'ineligible').length + (run.reclassifiedIneligible?.length ?? 0);
      run.synced = run.articles.filter(a => a.status === 'synced').length;
      run.completedAndSynced = run.articles.filter(a => a.status === 'synced' && a.publicComplete).length;
      finalizeEvent.status = 'finished'; finalizeEvent.endedAt = run.endedAt;
      finalizeEvent.elapsedMs = Math.max(0, clock() - new Date(finalizeStartedAt)); run.activeStep = null; await log();
    } finally {
      // A stale process cannot release a successor's token.
      await runLease('release', { owner: config.workerOwner, leaseId: acquired.lease.leaseId, baseDir: base, now: clock() }).catch(() => {});
    }
  }
  return run;
}
