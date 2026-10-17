import test from 'node:test';
import assert from 'node:assert/strict';
import { publicReaderFailure } from '../src/acquisition/reader-error.mjs';

test('ブラウザー起動と公開ページのDNS・通信失敗を区別し、記事の取得失敗へ一括しない', () => {
  assert.deepEqual(publicReaderFailure(new Error('browserType.launch: Target page has been closed'), 'browser_launch'),
    { code: 'BROWSER_LAUNCH_FAILED', stage: 'browser_launch' });
  assert.deepEqual(publicReaderFailure(new Error('page.goto: net::ERR_NAME_NOT_RESOLVED'), 'navigation'),
    { code: 'DNS_RESOLUTION_FAILED', stage: 'navigation' });
  assert.equal(publicReaderFailure(new Error('page.goto: net::ERR_CONNECTION_RESET'), 'navigation').code, 'NETWORK_FAILED');
});

test('本文・購入境界の待機失敗は段階を残し、HTTPエラーも保持する', () => {
  const error = new Error('waiting for selector'); error.name = 'TimeoutError';
  assert.deepEqual(publicReaderFailure(error, 'body_wait'), { code: 'TIMEOUT', stage: 'body_wait' });
  assert.deepEqual(publicReaderFailure(error, 'boundary_wait'), { code: 'TIMEOUT', stage: 'boundary_wait' });
  assert.equal(publicReaderFailure(new Error('HTTP_404'), 'navigation').code, 'HTTP_404');
});

test('任意のエラー本文やパス・トークン・不正な段階名を出力へ漏らさない', () => {
  const privateValue = 'token=not-a-real-secret /private/user-data';
  const result = publicReaderFailure(new Error(privateValue), privateValue);
  assert.deepEqual(result, { code: 'PUBLIC_READ_FAILED', stage: 'unknown' });
  assert.ok(!JSON.stringify(result).includes(privateValue));
});
