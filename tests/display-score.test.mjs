import test from 'node:test';
import assert from 'node:assert/strict';
import { axisScoreOfFive, compactScoreText, displayEvaluationMarkdown, overallScore, scoreTier } from '../src/app/public/display-score.mjs';

test('総合点は記事品質と適合の平均を100点満点の整数で表示し、Mでは変わらない', () => {
  const scores = { Q: { score: 80 }, F: { score: 78.8 }, M: { score: 0 } };
  assert.equal(overallScore(scores), 79);
  assert.equal(overallScore({ ...scores, M: { score: 100 } }), 79);
  assert.equal(overallScore({ Q: { score: null }, F: { score: 100 } }), null);
});

test('カードの色分けは表示する総合点の50/51/79/80点で切り替わる', () => {
  assert.equal(scoreTier(50), 'low');
  assert.equal(scoreTier(51), 'mid');
  assert.equal(scoreTier(79), 'mid');
  assert.equal(scoreTier(80), 'high');
  assert.equal(scoreTier(null), 'unrated');
});

test('既存の0〜4点を比率の変わらない5点満点として表示する', () => {
  assert.deepEqual([0, 1, 2, 3, 4].map(axisScoreOfFive), ['0.0', '1.3', '2.5', '3.8', '5.0']);
  assert.equal(axisScoreOfFive(null), null);
});

test('ホームカードのQ/F/Mは小数第2位まで必要な桁だけ表示する', () => {
  assert.deepEqual([56.25, 50, 57.5, null].map(compactScoreText), ['56.25', '50', '57.5', '—']);
});

test('ダウンロード表示だけを5点満点へ換算し、根拠文と保存原本は変えない', () => {
  const original = '各項目は0〜4点。\n#### Q1 説明：3/4点\n\n根拠：原文に3/4点とある。';
  const shown = displayEvaluationMarkdown(original);
  assert.match(shown, /5点満点に比率換算/);
  assert.match(shown, /#### Q1 説明：3\.8\/5点/);
  assert.match(shown, /根拠：原文に3\/4点とある。/);
  assert.match(original, /#### Q1 説明：3\/4点/);
});
