import { mkdir, open, unlink, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { listReports, loadReportStates, readEvaluationMarkdown, readWritingNote } from '../src/reports/report-store.mjs';
import { buildDiscoverySync, buildSyncBatch, syncRecordPayload } from '../src/cloudflare/sync-sql.mjs';
import { verifySyncedRecords } from '../src/cloudflare/verify-sync.mjs';
import { executeD1 } from '../src/cloudflare/d1-command.mjs';
import { loadPurchasedArticles, withCurrentPurchaseStatus } from '../src/purchases/owned-articles.mjs';
import { queueView, refreshEvaluationQueue } from '../src/discovery/evaluation-queue.mjs';
import { evaluationCompletion } from '../src/reports/completion.mjs';
import { atomicJSON, readJSON, listBatches, saveBatch, dueBatchDate } from '../src/operations/batches.mjs';
import { acquireFileLock } from '../src/operations/file-lock.mjs';

const dryRun = process.argv.includes('--dry-run'), full = process.argv.includes('--full'), local = process.argv.includes('--local');
const forceIds = process.argv.filter(arg => arg.startsWith('--force-report=')).map(arg => arg.slice('--force-report='.length));
if (forceIds.length > 1000 || forceIds.some(id => !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(id))) throw new Error('INVALID_SYNC_IDS');
const baseDir = resolve('.app-data'), runtime = resolve('.codex-runtime/cloudflare');
const manifestPath = resolve(runtime, `${local ? 'local-' : ''}sync-manifest.json`);
await mkdir(runtime, { recursive: true, mode: 0o700 });
const lockPath = resolve(runtime, `${local ? 'local-' : ''}sync.lock`);
let lock;
if (!dryRun) {
  lock = await acquireFileLock(lockPath, 'D1_SYNC_ALREADY_RUNNING');
}
try {
  const settings = JSON.parse(await readFile(resolve('config/project-evaluation.json'), 'utf8'));
  const reports = await listReports(baseDir), reportStates = await loadReportStates(reports, baseDir);
  if ([...reportStates.values()].some(saved => saved.revisionInProgress)) throw new Error('REPORT_REVISION_IN_PROGRESS');
  const purchased = await loadPurchasedArticles(baseDir);
  const records = await Promise.all(reports.map(async report => ({ report: withCurrentPurchaseStatus(report, purchased),
    evaluationMarkdown: await readEvaluationMarkdown(report.id, baseDir), writingNoteMarkdown: await readWritingNote(report.id, baseDir) })));
  const oldManifest = await readJSON(manifestPath, {}), previous = full ? {} : { ...oldManifest };
  for (const id of forceIds) {
    if (!records.some(record => record.report.id === id)) throw new Error('SYNC_REPORT_NOT_FOUND');
    delete previous[id];
  }
  const batch = buildSyncBatch(records, settings.version, previous);
  const discovery = (await readJSON(resolve(baseDir, 'discovery/state.json')))?.latest;
  let queue = null;
  if (discovery) {
    const date = discovery.batchDate ?? dueBatchDate(discovery.observedAt);
    const oldBatch = await readJSON(resolve(baseDir, `discovery/batches/${date}.json`));
    if (!oldBatch) await saveBatch(discovery, { date, baseDir });
    queue = refreshEvaluationQueue(await readJSON(resolve(baseDir, 'discovery/evaluation-queue.json')), discovery, reports,
      new Date().toISOString(), { reportStates });
  }
  const batches = await listBatches(baseDir);
  const currentUrls = new Set(discovery ? ['brain', 'note', 'tips'].flatMap(site =>
    ['new', 'popular'].flatMap(kind => discovery[kind]?.[site]?.map(a => a.url) ?? [])) : []);
  const verified = { ...(oldManifest._verified ?? {}) }, pending = { ...(oldManifest._verificationPending ?? {}) };
  const verifyRecords = records.filter(record => {
    const id = record.report.id, hash = syncRecordPayload(record).fingerprint;
    const currentComplete = currentUrls.has(record.report.article.url)
      && evaluationCompletion(record.report, reportStates.get(id)).complete;
    return previous[id] !== hash || pending[id] || (currentComplete && verified[id] !== hash);
  });
  console.log(`同期対象: ${batch.changedReports}件 / ローカル合計: ${reports.length}件 / 内容照合対象: ${verifyRecords.length}件`);
  if (!dryRun) {
    await executeD1('SELECT COUNT(*) AS report_count FROM reports;', { local });
    if (batch.sql) await executeD1(batch.sql, { local });
    for (const record of verifyRecords) pending[record.report.id] = syncRecordPayload(record).fingerprint;
    const manifest = { ...oldManifest, ...batch.manifest, _verified: verified, _verificationPending: pending };
    // 書込済みでも、照合失敗は次回必ず再開する。
    await atomicJSON(manifestPath, manifest);
    for (let i = 0; i < verifyRecords.length; i += 5) {
      const group = verifyRecords.slice(i, i + 5), ids = group.map(record => record.report.id);
      if (ids.some(id => !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(id))) throw new Error('INVALID_SYNC_ID');
      const rows = await executeD1(`SELECT id, summary_json, report_json, evaluation_md, writing_note_md FROM reports WHERE id IN (${ids.map(id => `'${id}'`).join(',')});`, { local });
      Object.assign(verified, verifySyncedRecords(group, rows));
      for (const id of ids) delete pending[id];
      await atomicJSON(manifestPath, manifest);
    }
    const recordByUrl = new Map(records.map(record => [record.report.article.url, record]));
    const forApp = snapshot => {
      if (!queue) return snapshot;
      const view = queueView(queue, snapshot);
      for (const [url, state] of Object.entries(view.current)) {
        const record = recordByUrl.get(url);
        state.synced = Boolean(record && verified[record.report.id] === syncRecordPayload(record).fingerprint);
      }
      return { ...snapshot, queue: view };
    };
    const index = batches.map(b => ({ date: b.batchDate, observedAt: b.observedAt, lastCollectionAt: b.lastCollectionAt }));
    const snapshotWrites = batches.map(b => ({ key: `discovery:${b.batchDate}`, snapshot: forApp(b) }));
    if (discovery) snapshotWrites.push({ key: 'latest_discovery', snapshot: forApp(discovery) });
    const fingerprints = { ...(oldManifest._batches ?? {}) };
    const changedSnapshots = snapshotWrites.map(({ key, snapshot }) => ({ key, snapshot,
      ...buildDiscoverySync(snapshot, key === 'latest_discovery' ? oldManifest._discoveryFingerprint : fingerprints[key], key),
    })).filter(b => b.changed);
    const indexJSON = JSON.stringify(index), indexHash = createHash('sha256').update(indexJSON).digest('hex');
    let sql = changedSnapshots.map(b => b.sql).join('');
    if (indexHash !== oldManifest._batchIndexFingerprint)
      sql += `INSERT INTO app_meta (key,value) VALUES ('discovery_batches','${indexJSON.replaceAll("'", "''")}') ON CONFLICT(key) DO UPDATE SET value=excluded.value;\n`;
    if (sql) await executeD1(sql, { local });
    for (const item of changedSnapshots) {
      const rows = await executeD1(`SELECT value FROM app_meta WHERE key='${item.key}';`, { local });
      if (rows[0]?.value !== JSON.stringify(item.snapshot)) throw new Error('D1_DISCOVERY_READBACK_MISMATCH');
      if (item.key === 'latest_discovery') manifest._discoveryFingerprint = item.fingerprint;
      else fingerprints[item.key] = item.fingerprint;
    }
    manifest._batches = fingerprints; manifest._batchIndexFingerprint = indexHash;
    manifest._lastVerifiedAt = new Date().toISOString();
    await atomicJSON(manifestPath, manifest);
    if (queue) await atomicJSON(resolve(baseDir, 'discovery/evaluation-queue.json'), queue);
    console.log(`D1内容照合: ${verifyRecords.length}件成功。日次一覧${changedSnapshots.length}件の反映確認が完了しました。`);
  }
} finally { if (lock) await lock.close(); }
