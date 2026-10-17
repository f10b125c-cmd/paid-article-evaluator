import { createHash } from 'node:crypto';
import { syncRecordPayload } from './sync-sql.mjs';

export function verifySyncedRecords(records, rows) {
  const byId = new Map(rows.map(row => [row.id, row]));
  const verified = {};
  for (const record of records) {
    const row = byId.get(record.report.id);
    if (!row) throw new Error(`D1_READBACK_MISSING:${record.report.id}`);
    const digest = createHash('sha256').update([row.summary_json, row.report_json, row.evaluation_md, row.writing_note_md].join('\0')).digest('hex');
    const expected = syncRecordPayload(record).fingerprint;
    if (digest !== expected) throw new Error(`D1_READBACK_MISMATCH:${record.report.id}`);
    verified[record.report.id] = expected;
  }
  return verified;
}
