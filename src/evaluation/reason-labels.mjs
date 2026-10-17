const labels = Object.freeze({
  ALREADY_OWNED: '購入済みなので重複購入を避ける。',
  POSSIBLY_ALREADY_OWNED: '購入済み一覧の題名と作者が一致する可能性があり、同一性の確認が必要。',
  OVER_BUDGET: '確認済み価格が記事購入の絶対上限を超えている。',
  OVER_PREFERRED_BUDGET: '絶対上限以内でも、通常予算を超えているため保留。',
  PREREQUISITE_CONFLICT: '記事に明記された必須条件が、登録された満たせない条件と衝突している。',
  PROJECT_MISSING: '目的または現在の課題が未登録。', OFFER_UNKNOWN: '単発の有料記事であることが未確認。',
  PRICE_UNKNOWN: '有料記事の現在価格を確認できない。', CURRENCY_UNSUPPORTED: '円建ての単発価格として予算と比較できない。',
  PRICE_REFRESH_REQUIRED: '価格確認から24時間超、セール終了、または価格の観測時刻を再確認する必要がある。',
  BUDGET_MISSING: '記事購入の絶対上限が未設定。', SOURCE_PARTIAL: '無料部分の全部を読めたと確認できない。',
  MEDIA_SCOPE_UNCONFIRMED: '未読の画像等が判断に影響するか未確認、または重要な情報が未読。',
  LOW_COVERAGE: 'QまたはFの評価可能割合が80%未満。', LOW_QUALITY: '確認した無料部分の説明材料が品質の基準に届かない。',
  LOW_FIT: '現在の課題への適合が低い。', SCORE_BELOW_BUY: 'QまたはFが購入推奨の基準に届かない。',
  NOVELTY_UNKNOWN_OR_LOW: '既知知識との差分を確認できない、または必要な新規性が不足。',
  PAID_OFFER_UNCLEAR: '公開販売説明の提供予定が具体的だと確認できない。',
  EXPECTED_NOVELTY_UNKNOWN_OR_ABSENT: '提供予定と登録知識を比較し、必要な未習得内容を特定できない。',
  LOW_CERTAINTY: '判定の確かさが低い。', BUY_CRITERIA_MET: '品質・現在の使い道・通常予算・最低軸点・具体的な提供予定を満たす。有料内容は未確認。',
  READ_FREE: '無料記事なので、有料記事の購入判断の対象外。', OFFER_UNSUPPORTED: '月額・セット商品は初回の購入判断の対象外。',
});
export function reasonLabel(code) {
  if (labels[code]) return labels[code];
  const axis = code.match(/^AXIS_MINIMUM_(Q[23]|F[1235])$/)?.[1];
  return axis ? `必須軸${axis}が購入推奨の最低条件を満たしていない。` : code;
}
