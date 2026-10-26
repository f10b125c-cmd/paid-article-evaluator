export const policyVersion = '0.6-draft';
export const axisWeights = Object.freeze({
  Q: Object.freeze({ Q1: 15, Q2: 30, Q3: 25, Q4: 20, Q5: 10 }),
  F: Object.freeze({ F1: 35, F2: 25, F3: 15, F4: 15, F5: 10 }),
  M: Object.freeze({ M1: 20, M2: 15, M3: 15, M4: 20, M5: 15, M6: 15 }),
  T: Object.freeze({ T1: 25, T2: 25, T3: 30, T4: 20 }),
});
export const thresholds = Object.freeze({ qualityBuy: 70, fitBuy: 75, trustBuy: 70,
  qualitySkip: 40, fitSkip: 50, coverage: 0.8 });
export const requiredAxisMinimums = Object.freeze({ Q2: 2, Q3: 2,
  F1: 3, F2: 3, F3: 2, F4: 2, F5: 2 });
export const requiredTrustAxisMinimums = Object.freeze({ T3: 2 });
export const projectFieldNames = Object.freeze(['goal', 'currentProblem', 'desiredKnowledge',
  'deliverables', 'primaryChannels', 'secondaryChannels', 'monetizationGoals', 'targetTheme',
  'stage', 'experience', 'tools', 'knownKnowledge', 'learningGaps', 'useBy', 'availableTime']);

export function scoreAxes(group, axes) {
  const weights = axisWeights[group];
  if (!weights || !axes || Object.keys(axes).length !== Object.keys(weights).length) {
    throw new TypeError('INVALID_AXES');
  }
  let evaluatedWeight = 0, weightedPoints = 0;
  for (const [id, weight] of Object.entries(weights)) {
    if (!Object.hasOwn(axes, id)) throw new TypeError('INVALID_AXES');
    const score = axes[id].score;
    if (score === null) continue;
    if (!Number.isInteger(score) || score < 0 || score > 4) throw new TypeError('INVALID_AXIS_SCORE');
    evaluatedWeight += weight;
    weightedPoints += weight * score;
  }
  return { score: evaluatedWeight ? 25 * weightedPoints / evaluatedWeight : null,
    coverage: evaluatedWeight / 100, evaluatedWeight };
}

// 表示で丸めた数値を閾値判定へ使わない。
export function scoreBand(quality, fit) {
  if (!Number.isFinite(quality) || !Number.isFinite(fit)) return 'unknown';
  if (quality < thresholds.qualitySkip || fit < thresholds.fitSkip) return 'skip';
  if (quality >= thresholds.qualityBuy && fit >= thresholds.fitBuy) return 'buy';
  return 'hold';
}
