import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateWithGemini, geminiEndpoint } from '../src/ai/gemini-evaluate.mjs';
import { buildEvaluationRequest } from '../src/ai/evaluation-prompt.mjs';
import { makeSettings, trialNow } from './fixtures/gemini-settings.mjs';
import { makeContext, makeAnalysis } from './fixtures/evaluation-fiction.mjs';
import { isValidatedAnalysis, analysisMatchesContext } from '../src/evaluation/validate-analysis.mjs';
import { decidePurchase } from '../src/evaluation/decide-purchase.mjs';
import { renderWritingNote } from '../src/writing/render-note.mjs';

const secret = 'fictional-key-never-use';
const success = analysis => new Response(JSON.stringify({ object: 'interaction', model: 'gemini-3.8-flash', status: 'completed',
  steps: [{ type: 'model_output', content: [{ type: 'text', text: JSON.stringify(analysis ?? makeAnalysis()) }] }],
  usage: { total_input_tokens: 100, total_output_tokens: 200, total_thought_tokens: 50, total_tokens: 350 } }), { status: 200 });
function options(overrides = {}) {
  return { context: makeContext(), config: makeSettings(), env: { GEMINI_API_KEY: secret }, now: trialNow,
    quota: { reserve: () => ({ status: 'reserved', id: 'fiction-reservation' }) }, fetchImpl: async () => success(), ...overrides };
}

test('無料モデルへ1回送信し、検証した分析だけを購入判定とノート生成へ渡す', async () => {
  let calls = 0, reserved = false;
  const result = await evaluateWithGemini(options({ quota: { reserve: () => { reserved = true; return { status: 'reserved' }; } },
    fetchImpl: async (url, request) => {
      calls++; assert.equal(reserved, true); assert.equal(url, geminiEndpoint);
      assert.equal(request.method, 'POST'); assert.equal(request.redirect, 'error');
      assert.equal(request.headers['x-goog-api-key'], secret); assert.equal(url.includes(secret), false);
      const body = JSON.parse(request.body);
      assert.equal(body.service_tier, 'standard'); assert.equal(body.store, false); assert.equal(body.stream, false);
      assert.equal(body.generation_config.max_output_tokens, 32768); assert.equal(body.tools, undefined);
      assert.equal(body.response_format.mime_type, 'application/json');
      return success();
    } }));
  assert.equal(calls, 1); assert.equal(result.status, 'completed'); assert.equal(result.networkCalls, 1);
  assert.equal(isValidatedAnalysis(result.analysis), true); assert.equal(analysisMatchesContext(result.analysis, result.context), true);
  assert.equal(JSON.stringify(result).includes(secret), false); assert.equal(result.usage.total_tokens, 350);
  const decision = decidePurchase({ ...result.context, analysis: result.analysis, now: trialNow });
  assert.equal(decision.recommendation, 'buy');
  const note = renderWritingNote({ analysis: result.analysis, context: result.context, decision,
    metadata: { title: '架空の接続試験', site: 'fiction', author: null, url: null, analysisId: 'gemini-test',
      evaluatedAt: trialNow, fictional: true, evaluationOrigin: 'gemini' } });
  assert.match(note, /Gemini APIで分析した接続試験/); assert.doesNotMatch(note, /人手で採点/);
});

test('送信対象を段落と必要設定に絞り、価格予算・内部ID・余分な段落データを送らない', () => {
  const context = makeContext(); context.paragraphs[0].html = 'hidden-secret-data';
  const request = buildEvaluationRequest(context, makeSettings());
  const input = JSON.parse(request.input);
  assert.deepEqual(Object.keys(input.paragraphs[0]), ['id', 'text']);
  assert.equal(request.input.includes('hidden-secret-data'), false);
  assert.equal(input.project.id, undefined); assert.equal(input.project.preferredArticlePriceJPY, undefined);
  assert.equal(input.source.displayedPrice, 1980);
  assert.equal(JSON.stringify(request.response_format.schema).includes('maxLength'), false);
});

test('未設定キー・有料・古い確認・不明モデルは枠予約も通信もしない', async () => {
  for (const change of [o => { o.env = {}; }, o => { o.config.billingTier = 'paid'; },
    o => { o.config.model = 'paid-model'; }, o => { o.config.freePricingConfirmedAt = '2026-09-17T01:00:00Z'; },
    o => { o.config.projectId = null; }, o => { o.env.GEMINI_API_KEY = 123; }]) {
    const o = options({ quota: { reserve: () => assert.fail('予約不要') }, fetchImpl: () => assert.fail('通信不要') });
    change(o); const result = await evaluateWithGemini(o); assert.equal(result.code, 'AI_NOT_READY'); assert.equal(result.networkCalls, 0);
  }
});

test('不正キー形式・不明境界・大きすぎる入力・枠なしは通信前に止める', async () => {
  for (const [change, code] of [
    [o => { o.env.GEMINI_API_KEY = 'key\ninjection'; }, 'INVALID_API_KEY_FORMAT'],
    [o => { o.context.source.scopeStatus = 'unknown'; }, 'INVALID_CONTEXT'],
    [o => { o.config.maxInputTokensPerRequest = 100; }, 'INPUT_SIZE_LIMIT'],
    [o => { o.quota = null; }, 'QUOTA_LEDGER_REQUIRED'],
    [o => { o.quota = { reserve: () => ({ status: 'blocked', code: 'APP_DAILY_LIMIT' }) }; }, 'APP_DAILY_LIMIT'],
    [o => { o.quota = { reserve: () => { throw new Error(secret); } }; }, 'QUOTA_LEDGER_ERROR'],
  ]) {
    const o = options({ fetchImpl: () => assert.fail('通信不要') }); change(o);
    const result = await evaluateWithGemini(o); assert.equal(result.code, code); assert.equal(result.networkCalls, 0);
    assert.equal(JSON.stringify(result).includes(secret), false);
  }
});

test('HTTPエラーを分類し、エラー本文の秘密値を露出せず自動再試行しない', async () => {
  for (const [status, code] of [[400, 'API_REQUEST_REJECTED'], [401, 'API_AUTH_OR_PERMISSION'], [403, 'API_AUTH_OR_PERMISSION'],
    [404, 'API_MODEL_OR_ROUTE_NOT_FOUND'], [429, 'API_RATE_LIMIT'], [500, 'API_TEMPORARILY_UNAVAILABLE'], [503, 'API_TEMPORARILY_UNAVAILABLE']]) {
    let calls = 0;
    const result = await evaluateWithGemini(options({ fetchImpl: async () => { calls++; return new Response(secret, { status }); } }));
    assert.equal(calls, 1); assert.equal(result.code, code); assert.equal(result.httpStatus, status);
    assert.equal(JSON.stringify(result).includes(secret), false);
  }
});

test('ネットワーク失敗を安全に返し、失敗した予約を解除しない', async () => {
  let reserved = 0, calls = 0;
  const result = await evaluateWithGemini(options({ quota: { reserve: () => { reserved++; return { status: 'reserved' }; } },
    fetchImpl: () => { calls++; throw new Error(secret); } }));
  assert.equal(result.code, 'API_NETWORK_OR_TIMEOUT'); assert.equal(reserved, 1); assert.equal(calls, 1);
  assert.equal(JSON.stringify(result).includes(secret), false);
});

test('不正JSON・巨大API応答・不完全出力・別モデル・非テキスト出力を採用しない', async () => {
  const base = { object: 'interaction', model: 'gemini-3.8-flash', status: 'completed', steps: [] };
  for (const body of ['{broken', 'x'.repeat(512001), JSON.stringify({ ...base, status: 'incomplete' }),
    JSON.stringify({ ...base, model: 'other-model' }), JSON.stringify(base),
    JSON.stringify({ ...base, steps: [{ type: 'model_output', content: [{ type: 'image', text: '{}' }] }] })]) {
    const result = await evaluateWithGemini(options({ fetchImpl: async () => new Response(body) }));
    assert.equal(result.status, 'failed'); assert.equal(result.networkCalls, 1); assert.equal(result.analysis, undefined);
  }
});

test('schema違反・架空根拠・モデルが追加する購入結論は採用せず、再生成しない', async () => {
  for (const change of [a => { a.recommendation = 'buy'; }, a => { delete a.counterarguments; },
    a => { a.summary.evidenceIds = ['fabricated']; }]) {
    const raw = makeAnalysis(); change(raw); let calls = 0;
    const result = await evaluateWithGemini(options({ fetchImpl: async () => { calls++; return success(raw); } }));
    assert.equal(result.code, 'API_ANALYSIS_INVALID'); assert.equal(result.analysis, undefined); assert.equal(calls, 1);
  }
});

test('処理開始時の入力を保持し、通信中の設定・本文変更を別の判定に流用しない', async () => {
  const o = options();
  o.fetchImpl = async () => { o.context.paragraphs[0].text = '変更済み'; o.config.model = 'changed'; return success(); };
  const result = await evaluateWithGemini(o);
  assert.equal(result.status, 'completed'); assert.equal(result.model, 'gemini-3.8-flash');
  assert.equal(analysisMatchesContext(result.analysis, result.context), true);
  assert.equal(analysisMatchesContext(result.analysis, o.context), false);
});
