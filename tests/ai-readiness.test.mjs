import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkAiReadiness } from '../src/ai/check-readiness.mjs';

const now = '2026-09-19T01:00:00Z';
const settings = () => ({ provider: 'gemini', projectId: 'project-fiction', model: 'gemini-3.8-flash', keyEnvironmentVariable: 'GEMINI_API_KEY',
  freeOnly: true, billingTier: 'free', tierAndQuotaConfirmedAt: now, freePricingConfirmedAt: now,
  projectRpm: 5, projectInputTpm: 10000, projectRpd: 20, appRequestsPerMinute: 1, appRequestsPerDay: 10,
  maxInputTokensPerRequest: 8000, maxOutputTokensPerRequest: 8000 });
test('確認済み設定でも接続試験の準備状態であり、API通信や枠予約をしない', () => {
  const result = checkAiReadiness(settings(), { keyAvailable: true, now });
  assert.equal(result.status, 'ready_for_connection_trial'); assert.equal(result.networkCalls, 0);
  assert.equal(result.billingVerification, 'user_declaration_only'); assert.equal(result.quotaReservation, 'not_reserved_by_preflight');
});
test('キーなし・無料状態未確認・有料設定を準備完了にしない', () => {
  assert.equal(checkAiReadiness(settings(), { keyAvailable: false, now }).status, 'not_ready');
  for (const edit of [cfg => { cfg.billingTier = null; }, cfg => { cfg.billingTier = 'paid'; }, cfg => { cfg.freeOnly = false; }]) {
    const config = settings(); edit(config);
    assert.equal(checkAiReadiness(config, { keyAvailable: true, now }).status, 'not_ready');
  }
});
test('不明モデル・別のキー変数・秘密値入り設定を拒否し、値は出力しない', () => {
  for (const edit of [cfg => { cfg.model = 'paid-model'; }, cfg => { cfg.keyEnvironmentVariable = 'GOOGLE_API_KEY'; },
    cfg => { cfg.apiKey = 'fictional-secret-value'; }]) {
    const config = settings(); edit(config);
    const result = checkAiReadiness(config, { keyAvailable: true, now });
    assert.equal(result.status, 'not_ready'); assert.equal(JSON.stringify(result).includes('fictional-secret-value'), false);
  }
});
test('設定なし・負値・文字列・プロジェクト枠超過を止める', () => {
  for (const edit of [cfg => { cfg.appRequestsPerDay = null; }, cfg => { cfg.appRequestsPerDay = '10'; },
    cfg => { cfg.appRequestsPerMinute = -1; }, cfg => { cfg.appRequestsPerDay = 21; },
    cfg => { cfg.maxInputTokensPerRequest = 10001; }]) {
    const config = settings(); edit(config);
    assert.equal(checkAiReadiness(config, { keyAvailable: true, now }).status, 'not_ready');
  }
});
test('24時間を超えた・未来の無料状態／料金確認は再確認待ち', () => {
  for (const confirmedAt of ['2026-09-18T00:59:59Z', '2026-09-20T01:00:00Z', 'invalid']) {
    const config = settings(); config.freePricingConfirmedAt = confirmedAt;
    assert.equal(checkAiReadiness(config, { keyAvailable: true, now }).status, 'not_ready');
  }
});
