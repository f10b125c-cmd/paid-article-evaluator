import { dirname, join } from 'node:path';
import { rm } from 'node:fs/promises';
import { listReports } from '../src/reports/report-store.mjs';
import { stagePublicCandidate } from '../src/acquisition/stage-public-candidate.mjs';
import { evaluateStaged, saveEvaluated } from '../src/pipeline/evaluate.mjs';

const cwd = process.cwd();
const execute = process.argv.includes('--execute');
const reports = await listReports(join(cwd, '.app-data'));
const targets = reports.filter(report => report?.scores?.Q?.score >= 70
  && Number.isInteger(report?.source?.priceJPY) && report.source.priceJPY <= 3000)
  .sort((a, b) => a.evaluatedAt.localeCompare(b.evaluatedAt) || a.id.localeCompare(b.id));
if (targets.length !== 409) {
  console.error(JSON.stringify({ status: 'refused', code: 'TARGET_COUNT_CHANGED', selected: targets.length, expected: 409 }));
  process.exitCode = 2;
} else if (!execute) {
  console.log(JSON.stringify({ status: 'planned', selected: targets.length,
    criteria: { qualityMinimum: 70, priceMaximumJPY: 3000 },
    estimate: { elapsedMs: 28_529_386, inputTokens: 7_727_264, outputTokens: 1_758_810 },
    instruction: 'Add --execute to re-read, evaluate, and transactionally revise these 409 completed reports.' }));
} else {
  const root = join(cwd, '.codex-runtime/manual-staging/reevaluation-quality70-budget3000');
  const results = [];
  for (const report of targets) {
    let staged;
    try {
      staged = await stagePublicCandidate({ site: report.article.site, url: report.article.url, root, cwd });
      if (staged.status !== 'staged') throw new Error(staged.reason?.code ?? 'STAGE_FAILED');
      const evaluation = await evaluateStaged({ stagedPath: staged.stagedPath, stagingRoot: root, cwd, forceReevaluation: true });
      const saved = await saveEvaluated({ evaluation, cwd, reevaluateComplete: true });
      results.push({ id: report.id, status: saved.status, recommendation: saved.recommendation });
    } catch (error) {
      results.push({ id: report.id, status: 'failed', reason: /^[A-Z][A-Z0-9_]{2,100}$/.test(error?.code ?? error?.message ?? '')
        ? error.code ?? error.message : 'REEVALUATION_FAILED' });
    } finally {
      if (staged?.path) await rm(dirname(staged.path), { recursive: true, force: true });
    }
  }
  await rm(root, { recursive: true, force: true });
  const succeeded = results.filter(result => result.status === 'completed').length;
  console.log(JSON.stringify({ status: succeeded === targets.length ? 'completed' : 'partial', selected: targets.length,
    succeeded, failed: results.length - succeeded, results }));
  if (succeeded !== targets.length) process.exitCode = 1;
}
