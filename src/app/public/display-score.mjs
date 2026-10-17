// 表示専用。購入判定と保存済みの軸点数は変更しない。
export function overallScore(scores) {
  const quality = scores?.Q?.score, fit = scores?.F?.score;
  if (!Number.isFinite(quality) || !Number.isFinite(fit)) return null;
  return Math.round((quality + fit) / 2);
}

export function compactScoreText(value) {
  if (!Number.isFinite(value)) return '—';
  return String(Number(value.toFixed(2)));
}

export function scoreTier(value) {
  if (!Number.isInteger(value) || value < 0 || value > 100) return 'unrated';
  if (value <= 50) return 'low';
  if (value < 80) return 'mid';
  return 'high';
}

export function axisScoreOfFive(value) {
  if (value === null || value === undefined) return null;
  if (!Number.isInteger(value) || value < 0 || value > 4) return null;
  return (value * 5 / 4).toFixed(1);
}

export function displayEvaluationMarkdown(markdown) {
  return markdown
    .replace('各項目は0〜4点。', '各項目は保存時の0〜4点を5点満点に比率換算（小数第1位）して表示しています。')
    .replace(/^(#### [QFM]\d+ [^\n：]+：)([0-4])\/4点/gm,
      (_match, heading, score) => `${heading}${axisScoreOfFive(Number(score))}/5点`);
}
