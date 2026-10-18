import { join } from 'node:path';
import { readReport, readEvaluationMarkdown, readWritingNote } from '../reports/report-store.mjs';
import { loadPurchasedArticles, withCurrentPurchaseStatus } from '../purchases/owned-articles.mjs';
import { syncRecordPayload } from '../cloudflare/sync-sql.mjs';
import { verifySyncedRecords } from '../cloudflare/verify-sync.mjs';
import { executeD1 } from '../cloudflare/d1-command.mjs';

export async function loadSyncRecords(ids, cwd = process.cwd()) {
  if (!Array.isArray(ids) || ids.length > 10_000 || ids.some(id => !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(id)))
    throw new Error('INVALID_SYNC_IDS');
  const base = join(cwd, '.app-data'), purchased = await loadPurchasedArticles(base);
  return Promise.all([...new Set(ids)].map(async id => {
    const [report, evaluationMarkdown, writingNoteMarkdown] = await Promise.all([
      readReport(id, base), readEvaluationMarkdown(id, base), readWritingNote(id, base),
    ]);
    if (!report || !evaluationMarkdown?.trim() || !writingNoteMarkdown?.trim()) throw new Error('SYNC_ARTIFACTS_MISSING');
    return { report: withCurrentPurchaseStatus(report, purchased), evaluationMarkdown, writingNoteMarkdown };
  }));
}

export async function verifyRemoteReports({ ids, cwd = process.cwd(), local = false, execute = executeD1 }) {
  const records = await loadSyncRecords(ids, cwd), fingerprints = {};
  for (let i = 0; i < records.length; i += 5) {
    const group = records.slice(i, i + 5);
    const rows = await execute(`SELECT id, summary_json, report_json, evaluation_md, writing_note_md FROM reports WHERE id IN (${group.map(r => `'${r.report.id}'`).join(',')});`, { local, cwd });
    Object.assign(fingerprints, verifySyncedRecords(group, rows));
  }
  return { status: 'verified', count: records.length, fingerprints };
}

export async function unverifiedIds(ids, manifest, cwd = process.cwd()) {
  const records = await loadSyncRecords(ids, cwd);
  return records.filter(record => {
    const id = record.report.id, hash = syncRecordPayload(record).fingerprint;
    return manifest?._verified?.[id] !== hash || Boolean(manifest?._verificationPending?.[id]);
  }).map(record => record.report.id);
}
