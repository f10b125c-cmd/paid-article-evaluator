// 保存の有無や購入判断と、公開範囲の評価完了は別の状態。
// Q/F/Mのnullは利用者設定の不足でも生じるため、点数では完了判定しない。
export function evaluationCompletion(report, { artifactsComplete = true, revisionInProgress = false } = {}) {
  const reasons = [];
  if (!report) reasons.push('REPORT_MISSING');
  else {
    if (report.source?.scopeStatus !== 'verified_public') reasons.push('PUBLIC_SCOPE_UNCONFIRMED');
    if (report.source?.unreadImageCount !== 0) reasons.push('PUBLIC_IMAGES_UNCONFIRMED');
  }
  if (!artifactsComplete) reasons.push('ARTIFACTS_MISSING');
  if (revisionInProgress) reasons.push('REPORT_REVISION_IN_PROGRESS');
  return { complete: reasons.length === 0, reasons };
}
