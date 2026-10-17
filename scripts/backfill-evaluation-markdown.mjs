import { backfillEvaluationMarkdowns } from '../src/reports/report-store.mjs';

try { console.log(JSON.stringify(await backfillEvaluationMarkdowns())); }
catch (error) {
  const code = /^[A-Z][A-Z0-9_]{2,80}$/.test(error?.message ?? '') ? error.message : 'BACKFILL_FAILED';
  console.error(JSON.stringify({ status: 'failed', code })); process.exitCode = 1;
}
