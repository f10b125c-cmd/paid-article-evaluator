import { policyVersion, axisWeights, thresholds, requiredAxisMinimums, requiredTrustAxisMinimums, scoreAxes, scoreBand } from './policy.mjs';
import { isValidatedAnalysis, analysisMatchesContext, validateContext } from './validate-analysis.mjs';
import { sourceSchema, validateShape } from './analysis-contract.mjs';

const trustedDecisions = new WeakMap();
const freeze = value => {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
};
export const decisionMatchesAnalysis = (decision, analysis) => trustedDecisions.has(decision) && trustedDecisions.get(decision) === analysis;

export function decidePurchase({ analysis, project, source, paragraphs, targetThemeId, purchaseStatus = 'unknown', now }) {
  const base = { policyVersion, recommendation: null, decisionStatus: 'failed', certainty: 'low',
    reasonCodes: [], scores: null, priceNeedsRefresh: false };
  const seal = result => { freeze(result); trustedDecisions.set(result, analysis); return result; };
  if (source?.offerType === 'free_article' && source.currentPrice !== null && source.currentPrice !== 0) {
    return seal({ ...base, reasonCodes: ['FREE_PRICE_CONTRADICTION'] });
  }
  if (!validateShape(source, sourceSchema).length && ['free_article', 'subscription', 'bundle'].includes(source.offerType)) {
    return seal({ ...base, decisionStatus: 'unsupported', reasonCodes: [source.offerType === 'free_article' ? 'READ_FREE' : 'OFFER_UNSUPPORTED'] });
  }
  if (!isValidatedAnalysis(analysis)) return seal({ ...base, reasonCodes: ['ANALYSIS_NOT_VALIDATED'] });
  const context = { project, source, paragraphs, targetThemeId };
  if (validateContext(context).length
    || !['unknown', 'not_owned', 'owned', 'dismissed'].includes(purchaseStatus)
    || !Number.isFinite(Date.parse(now ?? ''))) return seal({ ...base, reasonCodes: ['INVALID_DECISION_INPUT'] });
  if (!analysisMatchesContext(analysis, context)) return seal({ ...base, reasonCodes: ['ANALYSIS_CONTEXT_MISMATCH'] });
  // 検証時と異なる本文・設定・対象テーマへ分析を流用しない。
  const scores = { Q: scoreAxes('Q', analysis.qualityAxes), F: scoreAxes('F', analysis.fitAxes),
    M: scoreAxes('M', analysis.marketingAxes), T: scoreAxes('T', analysis.trustAxes) };
  const missingProject = !project?.fields.goal || !project?.fields.currentProblem;
  const priceConfirmed = source.currentPrice !== null && source.priceSource !== null && source.priceObservedAt !== null;
  const ageMs = priceConfirmed ? Date.parse(now) - Date.parse(source.priceObservedAt) : null;
  const priceNeedsRefresh = priceConfirmed && (ageMs < 0 || ageMs > 86_400_000
    || source.saleEndsAt !== null && Date.parse(now) >= Date.parse(source.saleEndsAt));
  const mediaIncomplete = source.unreadMedia && source.mediaImpactStatus !== 'non_material_confirmed';
  const scopeIncomplete = !['verified_public', 'user_declared_full'].includes(source.scopeStatus) || mediaIncomplete;
  const lowCoverage = scores.Q.coverage < thresholds.coverage || scores.F.coverage < thresholds.coverage;
  const lowTrustCoverage = scores.T.coverage < thresholds.coverage;
  const offerKnown = source.offerType === 'single_article';
  const currentSingleYenPrice = offerKnown && priceConfirmed && source.currency === 'JPY' && !priceNeedsRefresh;
  const budget = project?.maxArticlePriceJPY ?? null;
  const preferred = project?.preferredArticlePriceJPY ?? budget;
  const unknownPurchaseCondition = !currentSingleYenPrice || budget === null
    || Object.values(analysis.paidOfferChecks).some(check => check.value !== true);
  let certainty = missingProject || scopeIncomplete || lowCoverage || lowTrustCoverage ? 'low' : 'medium';
  if (certainty !== 'low' && source.inputMethod === 'url' && source.scopeStatus === 'verified_public'
    && scores.Q.coverage === 1 && scores.F.coverage === 1 && scores.T.coverage === 1
    && project.comparisonSettingsComplete && !unknownPurchaseCondition) certainty = 'high';
  const make = (recommendation, reasonCodes, decisionStatus = 'decided') => seal({ ...base, recommendation, reasonCodes,
    decisionStatus, certainty, scores, priceNeedsRefresh, priceAtDecision: source.currentPrice,
    purchaseStatusAtDecision: purchaseStatus });

  const definiteSkips = [];
  for (const warning of analysis.supplementalWarnings) definiteSkips.push(`WARNING_${warning.code}`);
  if (purchaseStatus === 'owned') definiteSkips.push('ALREADY_OWNED');
  if (currentSingleYenPrice && budget !== null && source.currentPrice > budget) definiteSkips.push('OVER_BUDGET');
  if (analysis.prerequisites.some(prerequisite => prerequisite.basis === 'explicit' && prerequisite.required
    && prerequisite.conflictConstraintId !== null)) definiteSkips.push('PREREQUISITE_CONFLICT');
  if (definiteSkips.length) return make('skip', definiteSkips);

  const missing = [];
  if (missingProject) missing.push('PROJECT_MISSING');
  if (!offerKnown) missing.push('OFFER_UNKNOWN');
  if (!priceConfirmed || source.currentPrice === 0) missing.push('PRICE_UNKNOWN');
  if (source.currency !== 'JPY') missing.push('CURRENCY_UNSUPPORTED');
  if (priceNeedsRefresh) missing.push('PRICE_REFRESH_REQUIRED');
  if (budget === null) missing.push('BUDGET_MISSING');
  if (scopeIncomplete) missing.push(mediaIncomplete ? 'MEDIA_SCOPE_UNCONFIRMED' : 'SOURCE_PARTIAL');
  if (lowCoverage) missing.push('LOW_COVERAGE');
  if (lowTrustCoverage) missing.push('TRUST_COVERAGE_LOW');
  if (missing.length) return make('hold', missing);

  if (scoreBand(scores.Q.score, scores.F.score) === 'skip') return make('skip', [
    ...(scores.Q.score < thresholds.qualitySkip ? ['LOW_QUALITY'] : []),
    ...(scores.F.score < thresholds.fitSkip ? ['LOW_FIT'] : []),
  ]);
  if (source.currentPrice > preferred) return make('hold', ['OVER_PREFERRED_BUDGET']);
  const unmet = [];
  if (scoreBand(scores.Q.score, scores.F.score) !== 'buy') unmet.push('SCORE_BELOW_BUY');
  for (const [id, minimum] of Object.entries(requiredAxisMinimums)) {
    const axis = Object.hasOwn(axisWeights.Q, id) ? analysis.qualityAxes[id] : analysis.fitAxes[id];
    if (axis.score === null || axis.score < minimum) unmet.push(id === 'F4' ? 'NOVELTY_UNKNOWN_OR_LOW' : `AXIS_MINIMUM_${id}`);
  }
  if (analysis.paidOfferChecks.PO1.value !== true) unmet.push('PAID_OFFER_UNCLEAR');
  if (analysis.paidOfferChecks.PO2.value !== true) unmet.push('EXPECTED_NOVELTY_UNKNOWN_OR_ABSENT');
  if (scores.T.score < thresholds.trustBuy) unmet.push('TRUST_SCORE_BELOW_BUY');
  for (const [id, minimum] of Object.entries(requiredTrustAxisMinimums)) {
    if (analysis.trustAxes[id].score === null || analysis.trustAxes[id].score < minimum) unmet.push(`TRUST_${id}_BELOW_BUY`);
  }
  if (certainty === 'low') unmet.push('LOW_CERTAINTY');
  return unmet.length ? make('hold', unmet) : make('buy', ['BUY_CRITERIA_MET']);
}
