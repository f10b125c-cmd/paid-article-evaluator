// 完全に架空の固定点数。AI接続や実記事の評価を行うコマンドではない。
import { makeContext, makeAnalysis } from '../tests/fixtures/evaluation-fiction.mjs';
import { validateAnalysis } from '../src/evaluation/validate-analysis.mjs';
import { decidePurchase } from '../src/evaluation/decide-purchase.mjs';
import { renderWritingNote } from '../src/writing/render-note.mjs';
import { saveWritingNote } from '../src/writing/save-note.mjs';
import { resolve } from 'node:path';

try {
  const context = makeContext();
  const checked = validateAnalysis(makeAnalysis(), context);
  if (checked.status !== 'valid') throw new Error('DEMO_ANALYSIS_INVALID');
  const analysis = checked.analysis;
  const decision = decidePurchase({ ...context, analysis, now: '2026-09-19T01:00:00Z' });
  const metadata = { title: '架空例：投稿前のプロフィール設計', url: null, analysisId: 'analysis-fiction-002',
    site: 'fiction', author: null,
    evaluatedAt: '2026-09-19T01:00:00Z', fictional: true };
  const markdown = renderWritingNote({ analysis, context, decision, metadata });
  const note = await saveWritingNote({ baseDir: resolve('writing-notes/generated'), site: 'fiction',
    articleId: 'profile-start-fiction', analysisId: metadata.analysisId, markdown });
  console.log(JSON.stringify({ fictional: true, scoring: 'human_fixed_test_values', aiCalls: 0,
    recommendation: decision.recommendation, scores: decision.scores, note }, null, 2));
} catch {
  console.error(JSON.stringify({ status: 'failed', code: 'DEMO_FAILED', aiCalls: 0 }));
  process.exitCode = 1;
}
