import { mkdir, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { listReports, loadReportStates } from '../reports/report-store.mjs';
import { evaluationCompletion } from '../reports/completion.mjs';
import { atomicJSON, readJSON, readBatch, saveBatch, dueBatchDate } from './batches.mjs';
import { mapWithConcurrency } from './map-with-concurrency.mjs';

export function executionDelta(before, after) {
  return { completed: Math.max(0, after.completed - before.completed),
    reading: Math.max(0, after.reading - before.reading) };
}
export function stalledExecution(history) {
  const last = history.slice(-2);
  return last.length === 2 && last.every(run => run.after.pending > 0 && run.delta.completed === 0 && run.delta.reading === 0);
}
async function metrics(baseDir) {
  const states = await loadReportStates(await listReports(baseDir), baseDir);
  const completed = [...states.values()].filter(saved => evaluationCompletion(saved.report, saved).complete).length;
  const queue = await readJSON(join(baseDir, 'discovery/evaluation-queue.json'), { items: [] });
  let names = [];
  try { names = await readdir(join(baseDir, 'reading-progress')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const progress = await mapWithConcurrency(names.filter(n => /^[a-f0-9]{64}\.json$/.test(n)), 12,
    n => readJSON(join(baseDir, 'reading-progress', n)));
  return { completed, pending: queue.items.filter(e => ['pending', 'needs_review'].includes(e.status)).length,
    reading: progress.reduce((sum, item) => sum + (item?.progressUnits ?? 0), 0) };
}
export async function executionStatus(action = 'status', { baseDir = resolve('.app-data'), now = new Date(), reason = '' } = {}) {
  if (!['start', 'checkpoint', 'finish', 'status'].includes(action)) throw new Error('INVALID_EXECUTION_ACTION');
  const directory = join(baseDir, 'operations'); await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'execution.json'), saved = await readJSON(path, { history: [], active: null });
  const date = dueBatchDate(now), discovery = await readJSON(join(baseDir, 'discovery/state.json'));
  let batch = await readBatch(date, baseDir);
  if (!batch && discovery?.latest?.observedAt && dueBatchDate(discovery.latest.observedAt) === date)
    batch = await saveBatch(discovery.latest, { date, baseDir });
  const after = await metrics(baseDir), hourKey = new Date(now).toISOString().slice(0, 13);
  const collectionIncomplete = !batch || Object.values(batch.coverage ?? {}).some(c => !['target_reached', 'disabled'].includes(c.status));
  const continuationRequired = after.pending > 0 || collectionIncomplete;
  if (action === 'start' && saved.active?.hourKey !== hourKey) {
    if (saved.active) saved.history.push({ ...saved.active, endedAt: new Date(now).toISOString(), after,
      delta: executionDelta(saved.active.before, after), reason: '前回の未終了記録から再開（停止原因は別途確認）' });
    saved.active = { hourKey, startedAt: new Date(now).toISOString(), before: after, batchDate: date };
  }
  if (action === 'finish') {
    if (!saved.active || !reason.trim() || reason.length > 300) throw new Error('EXECUTION_END_REASON_REQUIRED');
    // 記事単位の失敗や進捗報告を、残件のある実行を閉じる理由にしない。
    if (continuationRequired) throw new Error('CANNOT_FINISH_WITH_UNRESOLVED_WORK');
    saved.history.push({ ...saved.active, endedAt: new Date(now).toISOString(), after,
      delta: executionDelta(saved.active.before, after), reason });
    saved.active = null;
  }
  if (action === 'checkpoint' && saved.active) {
    if (reason.length > 300) throw new Error('EXECUTION_CHECKPOINT_REASON_TOO_LONG');
    saved.active.checkpoint = { at: new Date(now).toISOString(), metrics: after, reason: reason.trim() };
  }
  saved.history = saved.history.slice(-48); saved.latestMetrics = after; saved.checkedAt = new Date(now).toISOString();
  if (action !== 'status') await atomicJSON(path, saved);
  const stalled = stalledExecution(saved.history);
  return { batchDate: date, continuationRequired, collectionRequired: !batch, recoveryRequired: batch ? Object.entries(batch.coverage ?? {})
    .filter(([, value]) => !['target_reached', 'disabled'].includes(value.status)).map(([key]) => key) : [],
  ...after, stalled, nextAction: stalled ? '進捗停滞：キュー選択・画像確認経路・権限・完成版更新を調査し、別の処理可能記事を続行'
    : !batch ? '未実施の23時収集を実行' : '新着の未完了記事を1記事ずつ完成・同期確認する',
  lastExecutions: saved.history.slice(-2).map(run => ({ startedAt: run.startedAt, endedAt: run.endedAt, delta: run.delta, reason: run.reason })) };
}
