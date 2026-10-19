import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { formatUsageLimitSummary, usageLimitSummary } from '../src/pipeline/usage-report.mjs';

test('朝報告用にUSAGE_LIMIT時刻と同じ東京日付の評価トークン累計を集計する', async t => {
  const runsDir = await mkdtemp(join(tmpdir(), 'pipeline-usage-report-'));
  t.after(() => rm(runsDir, { recursive: true, force: true }));
  await writeFile(join(runsDir, '11111111-1111-4111-8111-111111111111.json'), JSON.stringify({ articles: [
    { startedAt: '2026-10-19T15:00:00.000Z', evaluationAttempts: [
      { observedAt: '2026-10-19T15:01:00.000Z', usage: { input_tokens: 1200, output_tokens: 120 } },
      { observedAt: '2026-10-19T16:00:00.000Z', usage: { input_tokens: 300, output_tokens: 50 } },
      { observedAt: '2026-10-19T20:30:00.000Z', failureClass: 'USAGE_LIMIT', usage: null },
      { observedAt: '2026-10-18T12:00:00.000Z', failureClass: 'USAGE_LIMIT', usage: { input_tokens: 2, output_tokens: 1 } },
    ] },
  ] }));
  const summary = await usageLimitSummary({ runsDir, now: new Date('2026-10-19T21:10:00.000Z') });
  assert.deepEqual(summary.events.map(event => event.timestamp), ['2026-10-19T20:30:00.000Z']);
  assert.deepEqual(summary.days['2026-10-20'], { inputTokens: 1500, outputTokens: 170, inputSamples: 2, outputSamples: 2, attempts: 3 });
  const text = formatUsageLimitSummary(summary);
  assert.match(text, /2026-10-20 05:30:00 JST/);
  assert.match(text, /2026-10-20の累計：入力 1,500 \/ 出力 170 tokens/);
  assert.match(text, /usage未返却の試行1件/);
});

test('対象期間にUSAGE_LIMITがなければ発生なしを明示する', async t => {
  const runsDir = await mkdtemp(join(tmpdir(), 'pipeline-usage-report-empty-'));
  t.after(() => rm(runsDir, { recursive: true, force: true }));
  await mkdir(runsDir, { recursive: true });
  const summary = await usageLimitSummary({ runsDir, now: new Date('2026-10-19T21:10:00.000Z') });
  assert.equal(formatUsageLimitSummary(summary), 'USAGE_LIMIT（直近24時間）：発生なし');
});
