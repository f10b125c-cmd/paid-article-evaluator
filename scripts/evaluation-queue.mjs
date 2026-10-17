import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { listReports, loadReportStates } from '../src/reports/report-store.mjs';
import { nextPending, queueCounts, refreshEvaluationQueue } from '../src/discovery/evaluation-queue.mjs';
import { listBatches } from '../src/operations/batches.mjs';

const directory = resolve('.app-data/discovery');
const queuePath = resolve(directory, 'evaluation-queue.json');
const state = JSON.parse(await readFile(resolve(directory, 'state.json'), 'utf8'));
let previous = null;
try { previous = JSON.parse(await readFile(queuePath, 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const reports = await listReports();
const queue = refreshEvaluationQueue(previous, state.latest, reports, new Date().toISOString(), {
  reportStates: await loadReportStates(reports), batches: await listBatches(),
});
const ineligibleUrl = process.argv.find(arg => arg.startsWith('--ineligible-url='))?.slice('--ineligible-url='.length);
const reason = process.argv.find(arg => arg.startsWith('--reason='))?.slice('--reason='.length);
if (ineligibleUrl) {
  if (!['free', 'subscription', 'bundle', 'owned', 'not_article'].includes(reason)) throw new Error('INVALID_INELIGIBLE_REASON');
  const target = queue.items.find(item => item.url === ineligibleUrl);
  if (!target || target.status === 'evaluated') throw new Error('CANDIDATE_NOT_MARKABLE');
  target.status = 'ineligible'; target.ineligibleReason = reason;
}
const reviewUrl = process.argv.find(arg => arg.startsWith('--review-url='))?.slice('--review-url='.length);
const reviewReason = process.argv.find(arg => arg.startsWith('--review-reason='))?.slice('--review-reason='.length);
if (reviewUrl) {
  if (typeof reviewReason !== 'string' || reviewReason.trim().length < 3 || reviewReason.length > 300)
    throw new Error('INVALID_REVIEW_REASON');
  const target = queue.items.find(item => item.url === reviewUrl);
  if (!target || !['pending', 'needs_review'].includes(target.status)) throw new Error('CANDIDATE_NOT_REVIEWABLE');
  target.status = 'needs_review'; target.reviewReason = reviewReason.trim(); target.reviewClassifiedAt = new Date().toISOString();
}
const reopenUrl = process.argv.find(arg => arg.startsWith('--reopen-url='))?.slice('--reopen-url='.length);
if (reopenUrl) {
  const target = queue.items.find(item => item.url === reopenUrl && item.status === 'ineligible');
  if (!target) throw new Error('CANDIDATE_NOT_REOPENABLE');
  target.status = 'pending'; delete target.ineligibleReason;
}
await mkdir(directory, { recursive: true, mode: 0o700 });
const temporary = `${queuePath}.tmp-${process.pid}`;
await writeFile(temporary, `${JSON.stringify(queue, null, 2)}\n`, { mode: 0o600 });
await rename(temporary, queuePath);
const counts = queueCounts(queue);
for (const site of ['brain', 'note', 'tips'])
  console.log(`${site}: 評価待ち${counts[site].pending}件 / 保留箱${counts[site].needs_review}件 / 評価済み${counts[site].evaluated}件 / 対象外${counts[site].ineligible}件 / 不要判断${counts[site].dismissed}件`);
const limitArgument = process.argv.find(arg => arg.startsWith('--limit='));
const limit = limitArgument ? Number(limitArgument.slice(8)) : 10;
if (!Number.isInteger(limit) || limit < 0 || limit > 100) throw new Error('INVALID_LIMIT');
for (const item of nextPending(queue, limit))
  console.log(`評価待ち ${item.site} ${item.url} ${item.title}${item.reportId ? ` [保存済み未完了 ID:${item.reportId} ${item.completionReasons?.join(',') ?? ''}]` : ''}`);
console.log(`キュー: ${queuePath}`);
