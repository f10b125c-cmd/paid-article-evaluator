import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { makeContext } from '../tests/fixtures/evaluation-fiction.mjs';
import { evaluateWithGemini } from '../src/ai/gemini-evaluate.mjs';
import { openQuotaLedger } from '../src/ai/quota-ledger.mjs';
import { decidePurchase } from '../src/evaluation/decide-purchase.mjs';
import { renderWritingNote } from '../src/writing/render-note.mjs';
import { saveWritingNote } from '../src/writing/save-note.mjs';

let quota, networkCalls = 0;
try {
  const config = JSON.parse(await readFile('config/ai-free.local.json', 'utf8'));
  const now = new Date().toISOString();
  const context = makeContext();
  context.source.priceObservedAt = now; // 架空価格の記録時刻。実サイトの価格確認ではない。
  await mkdir('.ai-runtime/results', { recursive: true, mode: 0o700 });
  quota = openQuotaLedger(resolve('.ai-runtime/quota.sqlite'));
  const result = await evaluateWithGemini({ context, config, quota, now,
    fetchImpl: (...args) => { networkCalls++; return fetch(...args); } });
  if (result.status !== 'completed') {
    console.error(JSON.stringify(result, null, 2)); process.exitCode = 1;
  } else {
    const analysisId = `gemini-trial-${randomUUID()}`;
    const decision = decidePurchase({ ...result.context, analysis: result.analysis, now });
    const metadata = { title: '架空資料：プロフィール設計（Gemini接続試験）', url: null, author: null,
      site: 'fiction', analysisId, evaluatedAt: now, fictional: true, evaluationOrigin: 'gemini' };
    const reportPath = resolve(`.ai-runtime/results/${analysisId}.json`);
    await writeFile(reportPath, JSON.stringify({ fictional: true, evaluationOrigin: 'gemini', evaluatedAt: now,
      model: result.model, promptVersion: result.promptVersion, analysis: result.analysis, warnings: result.warnings,
      usage: result.usage, decision }, null, 2), { flag: 'wx', mode: 0o600 });
    // 保存に失敗してもAIを呼び直さない。完了したJSONから手動で復旧する。
    const markdown = renderWritingNote({ analysis: result.analysis, context: result.context, decision, metadata });
    const note = await saveWritingNote({ baseDir: resolve('writing-notes/generated'), site: 'fiction',
      articleId: 'profile-start-gemini-trial', analysisId, markdown });
    console.log(JSON.stringify({ status: 'completed', fictional: true, evaluationOrigin: 'gemini',
      model: result.model, networkCalls, usage: result.usage, recommendation: decision.recommendation,
      scores: decision.scores, reportPath, note }, null, 2));
  }
} catch {
  console.error(JSON.stringify({ status: 'failed', code: 'GEMINI_TRIAL_SETUP_OR_SAVE_FAILED', networkCalls }));
  process.exitCode = 1;
} finally { quota?.close(); }
