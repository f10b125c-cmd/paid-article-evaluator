import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openQuotaLedger, pacificDay } from '../src/ai/quota-ledger.mjs';
import { makeSettings } from './fixtures/gemini-settings.mjs';

test('太平洋時間の午前0時で日付を変え、夏時間・冬時間も扱う', () => {
  assert.equal(pacificDay('2026-09-19T06:59:59Z'), '2026-09-18');
  assert.equal(pacificDay('2026-09-19T07:00:00Z'), '2026-09-19');
  assert.equal(pacificDay('2026-12-19T07:59:59Z'), '2026-12-18');
  assert.equal(pacificDay('2026-12-19T08:00:00Z'), '2026-12-19');
});
test('毎分上限とTPMを予約時に確認し、60秒後に再開できる', () => {
  const ledger = openQuotaLedger(':memory:'), settings = makeSettings();
  try {
    assert.equal(ledger.reserve(settings, '2026-09-19T09:00:00Z').status, 'reserved');
    assert.equal(ledger.reserve(settings, '2026-09-19T09:00:59Z').code, 'APP_MINUTE_LIMIT');
    assert.equal(ledger.reserve(settings, '2026-09-19T09:01:00Z').status, 'reserved');
    settings.appRequestsPerMinute = 5;
    assert.equal(ledger.reserve(settings, '2026-09-19T09:01:01Z').status, 'reserved');
    assert.equal(ledger.reserve(settings, '2026-09-19T09:01:02Z').code, 'PROJECT_INPUT_TPM_LIMIT');
  } finally { ledger.close(); }
});
test('日次上限はモデル切替で増やさず、太平洋時間の翌日なら再開できる', () => {
  const ledger = openQuotaLedger(':memory:'), settings = makeSettings(); settings.appRequestsPerDay = 1;
  try {
    assert.equal(ledger.reserve(settings, '2026-09-19T06:59:00Z').status, 'reserved');
    settings.model = 'gemini-3.7-flash';
    assert.equal(ledger.reserve(settings, '2026-09-19T06:59:01Z').code, 'APP_DAILY_LIMIT');
    assert.equal(ledger.reserve(settings, '2026-09-19T07:00:00Z').status, 'reserved');
    assert.equal(ledger.reserve(settings, '2026-09-19T06:59:59Z').code, 'QUOTA_CLOCK_BACKWARDS');
  } finally { ledger.close(); }
});
test('再起動・2接続でも予約を共有し、通信結果不明の回数を消さない', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'article-ai-quota-')); const path = join(dir, 'quota.sqlite');
  let first, second;
  try {
    first = openQuotaLedger(path); second = openQuotaLedger(path); const settings = makeSettings();
    assert.equal(first.reserve(settings, '2026-09-19T09:00:00Z').status, 'reserved');
    assert.equal(second.reserve(settings, '2026-09-19T09:00:01Z').code, 'APP_MINUTE_LIMIT');
    first.close(); first = openQuotaLedger(path);
    assert.equal(first.reserve(settings, '2026-09-19T09:00:02Z').code, 'APP_MINUTE_LIMIT');
    assert.equal(first.reserve(settings, '2026-09-19T09:01:00Z').dailyAttempts, 2);
    first.close(); assert.equal(first.reserve(settings, '2026-09-19T09:02:00Z').code, 'QUOTA_LEDGER_CLOSED');
  } finally { first?.close(); second?.close(); await rm(dir, { recursive: true, force: true }); }
});
