import { readFile, unlink } from 'node:fs/promises';
import { resolve, relative } from 'node:path';
import { saveCodexReport, completeCodexReport, repairCodexReport } from '../src/reports/report-store.mjs';
import { assertPipelineLease } from '../src/operations/lease-guard.mjs';

const inputPath = resolve(process.argv[2] ?? ''), incoming = resolve('.codex-runtime/incoming');
const rel = relative(incoming, inputPath), insideIncoming = rel && !rel.startsWith('..') && !rel.startsWith('/');
try {
  await assertPipelineLease();
  if (!insideIncoming) throw new Error('INPUT_MUST_BE_IN_INCOMING_DIRECTORY');
  const [inputText, settingsText] = await Promise.all([readFile(inputPath, 'utf8'), readFile(resolve('config/project-evaluation.json'), 'utf8')]);
  if (inputText.length > 200_000) throw new Error('INPUT_TOO_LARGE');
  const complete = process.argv.includes('--complete');
  const repair = process.argv.includes('--repair');
  const reevaluateComplete = process.argv.includes('--reevaluate-complete');
  if ([complete, repair, reevaluateComplete].filter(Boolean).length > 1) throw new Error('CONFLICTING_SAVE_MODES');
  const expectedSha256 = process.argv.find(arg => arg.startsWith('--expected-sha256='))?.slice('--expected-sha256='.length);
  if (reevaluateComplete && !expectedSha256) throw new Error('EXPECTED_SHA256_REQUIRED');
  const args = { input: JSON.parse(inputText), settings: JSON.parse(settingsText) };
  const result = repair ? await repairCodexReport({ id: args.input.id, expectedSha256 })
    : complete || reevaluateComplete ? await completeCodexReport({ ...args, expectedSha256, allowComplete: reevaluateComplete })
    : await saveCodexReport(args);
  await unlink(inputPath);
  console.log(JSON.stringify({ status: result.status, id: result.report.id, recommendation: result.report.decision.recommendation,
    scores: Object.fromEntries(Object.entries(result.report.scores).map(([k, v]) => [k, v.score])),
    evaluationPath: result.evaluationPath, notePath: result.notePath, revisionPath: result.revisionPath, sha256: result.sha256 }));
} catch (error) {
  const code = /^[A-Z][A-Z0-9_]{2,80}$/.test(error?.message ?? '') ? error.message : 'SAVE_FAILED';
  console.error(JSON.stringify({ status: 'failed', code })); process.exitCode = 1;
}
