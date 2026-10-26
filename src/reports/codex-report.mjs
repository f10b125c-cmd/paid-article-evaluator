import { axisWeights, requiredAxisMinimums, requiredTrustAxisMinimums, thresholds, scoreAxes, scoreBand } from '../evaluation/policy.mjs';
import { matchPurchasedArticle } from '../purchases/owned-articles.mjs';

export const reportFormatVersion = 'codex-report-4';
export const legacyReportFormatVersion = 'codex-report-3';
const sites = Object.freeze({ brain: 'brain-market.com', note: 'note.com', tips: 'tips.jp' });
const axes = Object.freeze(Object.fromEntries(Object.entries(axisWeights).map(([group, values]) => [group, Object.keys(values)])));
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const short = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const iso = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const safeId = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,79}$/.test(value);
const validUrl = (value, site) => {
  try { const url = new URL(value); return url.protocol === 'https:' && url.hostname === sites[site] && !url.username && !url.password && !url.port; }
  catch { return false; }
};
const detailedReason = value => short(value, 1200) && /^根拠：[^\n]{20,}\n採点理由：[^\n]{20,}\n不足・留保：[^\n]{20,}$/u.test(value.trim());
const axisObject = (value, group) => exact(value, axes[group]) && axes[group].every(id => {
  const item = value[id];
  return exact(item, ['score', 'reason']) && (item.score === null || Number.isInteger(item.score) && item.score >= 0 && item.score <= 4)
    && detailedReason(item.reason);
});
const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const requiredReportSections = Object.freeze(['良かった点', '悪かった点・不足', '公平な反論', 'あなたに使える理由',
  '今は使いにくい理由', '改善するなら', 'マーケティング目線で不足するもの', '筆者の思惑の仮説', '補足診断', '有料部分の未確認事項']);
const requiredNoteSections = Object.freeze(['参考になる構成', 'そのまま真似しない点', '自分の記事への応用例', '公開前チェック']);
function hasSections(markdown, sections) {
  const lines = markdown.split('\n').map(line => line.trim());
  let previous = -1;
  for (const name of sections) {
    const index = lines.findIndex((line, i) => i > previous && line === `## ${name}`);
    if (index < 0) return false;
    const next = lines.findIndex((line, i) => i > index && line.startsWith('## '));
    if (lines.slice(index + 1, next < 0 ? lines.length : next).join('\n').trim().length < 15) return false;
    previous = index;
  }
  return true;
}

function decideLegacy({ input, scores, settings, purchaseMatch }) {
  const reasons = [], source = input.source;
  if (purchaseMatch?.status === 'owned') return { recommendation: 'skip', certainty: 'high', reasons: ['ALREADY_OWNED'] };
  if (purchaseMatch?.status === 'possible') return { recommendation: 'hold', certainty: 'low', reasons: ['POSSIBLY_ALREADY_OWNED'] };
  const age = source.priceObservedAt === null ? Infinity : Date.parse(input.evaluatedAt) - Date.parse(source.priceObservedAt);
  const freshPrice = source.priceJPY !== null && source.currency === 'JPY' && source.priceObservedAt !== null && age >= 0 && age <= 86_400_000;
  if (freshPrice && source.priceJPY > settings.maxArticlePriceJPY) return { recommendation: 'skip', certainty: 'medium', reasons: ['OVER_BUDGET'] };
  if (source.scopeStatus !== 'verified_public') reasons.push('SOURCE_SCOPE_INCOMPLETE');
  if (['unknown', 'material'].includes(source.mediaImpact)) reasons.push('MEDIA_SCOPE_UNCONFIRMED');
  if (scores.Q.coverage < 0.8 || scores.F.coverage < 0.8) reasons.push('LOW_COVERAGE');
  if (!freshPrice) reasons.push('PRICE_REFRESH_REQUIRED');
  if (reasons.length) return { recommendation: 'hold', certainty: 'low', reasons };
  if (scores.Q.score < 40) return { recommendation: 'skip', certainty: 'medium', reasons: ['LOW_QUALITY'] };
  if (!settings.comparisonSettingsComplete) return { recommendation: 'hold', certainty: 'low', reasons: ['PROJECT_COMPARISON_INCOMPLETE'] };
  if (scoreBand(scores.Q.score, scores.F.score) === 'skip') {
    if (scores.F.score < 50) reasons.push('LOW_FIT');
    return { recommendation: 'skip', certainty: 'medium', reasons };
  }
  if (freshPrice && source.priceJPY > settings.preferredArticlePriceJPY) reasons.push('OVER_PREFERRED_BUDGET');
  if (scoreBand(scores.Q.score, scores.F.score) !== 'buy') reasons.push('SCORE_BELOW_BUY');
  for (const [id, minimum] of Object.entries(requiredAxisMinimums)) {
    const item = input.axes[Object.hasOwn(input.axes.Q, id) ? 'Q' : 'F'][id];
    if (item.score === null || item.score < minimum) reasons.push(`AXIS_MINIMUM_${id}`);
  }
  if (input.paidOfferChecks.PO1 !== true) reasons.push('PAID_OFFER_UNCLEAR');
  if (input.paidOfferChecks.PO2 !== true) reasons.push('EXPECTED_NOVELTY_UNKNOWN_OR_ABSENT');
  const unique = [...new Set(reasons)];
  return unique.length ? { recommendation: 'hold', certainty: 'low', reasons: unique }
    : { recommendation: 'buy', certainty: 'high', reasons: ['BUY_CRITERIA_MET'] };
}

const warningCodes = Object.freeze(['UNQUALIFIED_DIVINATION_OR_TREATMENT', 'FAKE_FOLLOWER_OR_SOCKPUPPET',
  'FABRICATED_LIVED_EXPERIENCE', 'COPYRIGHT_INFRINGEMENT_GUIDANCE']);
function decide({ input, scores, settings, purchaseMatch }) {
  if (input.formatVersion === legacyReportFormatVersion) return decideLegacy({ input, scores, settings, purchaseMatch });
  const source = input.source;
  if (input.warnings.length) return { recommendation: 'skip', certainty: 'high',
    reasons: input.warnings.map(item => `WARNING_${item.code}`) };
  if (purchaseMatch?.status === 'owned') return { recommendation: 'skip', certainty: 'high', reasons: ['ALREADY_OWNED'] };
  if (purchaseMatch?.status === 'possible') return { recommendation: 'hold', certainty: 'low', reasons: ['POSSIBLY_ALREADY_OWNED'] };
  const age = source.priceObservedAt === null ? Infinity : Date.parse(input.evaluatedAt) - Date.parse(source.priceObservedAt);
  const freshPrice = source.priceJPY !== null && source.currency === 'JPY' && source.priceObservedAt !== null && age >= 0 && age <= 86_400_000;
  if (freshPrice && source.priceJPY > settings.maxArticlePriceJPY) return { recommendation: 'skip', certainty: 'medium', reasons: ['OVER_BUDGET'] };
  const missing = [];
  if (source.scopeStatus !== 'verified_public') missing.push('SOURCE_SCOPE_INCOMPLETE');
  if (['unknown', 'material'].includes(source.mediaImpact)) missing.push('MEDIA_SCOPE_UNCONFIRMED');
  if (scores.Q.coverage < 0.8 || scores.F.coverage < 0.8) missing.push('LOW_COVERAGE');
  if (scores.T.coverage < thresholds.coverage) missing.push('TRUST_COVERAGE_LOW');
  if (!freshPrice) missing.push('PRICE_REFRESH_REQUIRED');
  if (missing.length) return { recommendation: 'hold', certainty: 'low', reasons: missing };
  if (scores.Q.score < 40) return { recommendation: 'skip', certainty: 'medium', reasons: ['LOW_QUALITY'] };
  if (!settings.comparisonSettingsComplete) return { recommendation: 'hold', certainty: 'low', reasons: ['PROJECT_COMPARISON_INCOMPLETE'] };
  if (scoreBand(scores.Q.score, scores.F.score) === 'skip') return { recommendation: 'skip', certainty: 'medium',
    reasons: [...(scores.Q.score < 40 ? ['LOW_QUALITY'] : []), ...(scores.F.score < 50 ? ['LOW_FIT'] : [])] };
  const reasons = [];
  if (freshPrice && source.priceJPY > settings.preferredArticlePriceJPY) reasons.push('OVER_PREFERRED_BUDGET');
  if (scoreBand(scores.Q.score, scores.F.score) !== 'buy') reasons.push('SCORE_BELOW_BUY');
  for (const [id, minimum] of Object.entries(requiredAxisMinimums)) {
    const item = input.axes[Object.hasOwn(input.axes.Q, id) ? 'Q' : 'F'][id];
    if (item.score === null || item.score < minimum) reasons.push(`AXIS_MINIMUM_${id}`);
  }
  if (input.paidOfferChecks.PO1 !== true) reasons.push('PAID_OFFER_UNCLEAR');
  if (input.paidOfferChecks.PO2 !== true) reasons.push('EXPECTED_NOVELTY_UNKNOWN_OR_ABSENT');
  if (scores.T.score < thresholds.trustBuy) reasons.push('TRUST_SCORE_BELOW_BUY');
  for (const [id, minimum] of Object.entries(requiredTrustAxisMinimums)) {
    if (input.axes.T[id].score === null || input.axes.T[id].score < minimum) reasons.push(`TRUST_${id}_BELOW_BUY`);
  }
  return reasons.length ? { recommendation: 'hold', certainty: 'low', reasons: [...new Set(reasons)] }
    : { recommendation: 'buy', certainty: 'high', reasons: ['BUY_CRITERIA_MET'] };
}

export function validateAndBuildReport(value, settings, purchasedArticles = []) {
  const legacy = value?.formatVersion === legacyReportFormatVersion;
  const root = ['formatVersion', 'id', 'article', 'evaluatedAt', 'source', 'axes', 'paidOfferChecks', 'summary',
    'reportMarkdown', 'writingReferenceMarkdown', 'evaluationOrigin', 'purchasedContentRead', ...(legacy ? [] : ['warnings'])];
  if (!exact(value, root) || ![reportFormatVersion, legacyReportFormatVersion].includes(value.formatVersion) || !safeId(value.id)
    || value.evaluationOrigin !== 'codex' || value.purchasedContentRead !== false || !iso(value.evaluatedAt)
    || Date.parse(value.evaluatedAt) > Date.now() + 60_000) throw new Error('INVALID_REPORT');
  if (!exact(value.article, ['site', 'title', 'url', 'author']) || !Object.hasOwn(sites, value.article.site)
    || !short(value.article.title, 300) || !validUrl(value.article.url, value.article.site)
    || value.article.author !== null && !short(value.article.author, 200)) throw new Error('INVALID_ARTICLE');
  const sourceKeys = ['scopeStatus', 'offerType', 'priceJPY', 'currency', 'priceObservedAt', 'unreadImageCount', 'mediaImpact'];
  const unreadImagesUnknown = value.source?.unreadImageCount === null;
  if (!exact(value.source, sourceKeys) || !['verified_public', 'partial'].includes(value.source.scopeStatus)
    || value.source.offerType !== 'single_article'
    || value.source.priceJPY !== null && (!Number.isInteger(value.source.priceJPY) || value.source.priceJPY <= 0 || value.source.priceJPY > 1_000_000)
    || ![null, 'JPY'].includes(value.source.currency) || value.source.priceObservedAt !== null && !iso(value.source.priceObservedAt)
    || value.source.priceObservedAt !== null && Date.parse(value.source.priceObservedAt) > Date.parse(value.evaluatedAt)
    || !unreadImagesUnknown && (!Number.isInteger(value.source.unreadImageCount) || value.source.unreadImageCount < 0 || value.source.unreadImageCount > 100)
    || !['none', 'unknown', 'non_material', 'material'].includes(value.source.mediaImpact)
    || unreadImagesUnknown && value.source.mediaImpact !== 'unknown'
    || value.source.unreadImageCount === 0 && value.source.mediaImpact !== 'none'
    || value.source.unreadImageCount !== null && value.source.unreadImageCount > 0 && value.source.mediaImpact === 'none') throw new Error('INVALID_SOURCE');
  const expectedGroups = legacy ? ['Q', 'F', 'M'] : ['Q', 'F', 'M', 'T'];
  if (!exact(value.axes, expectedGroups) || !axisObject(value.axes.Q, 'Q') || !axisObject(value.axes.F, 'F')
    || !axisObject(value.axes.M, 'M') || !legacy && !axisObject(value.axes.T, 'T')) throw new Error('INVALID_AXES');
  if (!legacy && (!Array.isArray(value.warnings) || value.warnings.length > warningCodes.length
    || value.warnings.some((item, index) => !exact(item, ['code', 'evidence']) || !warningCodes.includes(item.code)
      || !short(item.evidence, 800) || item.evidence.trim().length < 20
      || value.warnings.findIndex(other => other.code === item.code) !== index))) throw new Error('INVALID_WARNINGS');
  if (!exact(value.paidOfferChecks, ['PO1', 'PO2']) || ![true, false, null].includes(value.paidOfferChecks.PO1)
    || ![true, false, null].includes(value.paidOfferChecks.PO2)) throw new Error('INVALID_OFFER_CHECKS');
  if (!short(value.summary, 1600) || !short(value.reportMarkdown, 80_000) || value.reportMarkdown.length < 500
    || !short(value.writingReferenceMarkdown, 80_000) || value.writingReferenceMarkdown.length < 300
    || /(?:^|\n)\s*(?:\*\*)?(?:判定|結論)\s*[:：]/u.test(value.reportMarkdown)
    || !hasSections(value.reportMarkdown, requiredReportSections)
    || !hasSections(value.writingReferenceMarkdown, requiredNoteSections)) throw new Error('INVALID_CONTENT');
  if (!exact(settings, ['version', 'preferredArticlePriceJPY', 'maxArticlePriceJPY', 'comparisonSettingsComplete'])
    || !Number.isInteger(settings.version) || settings.version < 1 || !Number.isInteger(settings.preferredArticlePriceJPY)
    || !Number.isInteger(settings.maxArticlePriceJPY) || settings.preferredArticlePriceJPY > settings.maxArticlePriceJPY
    || typeof settings.comparisonSettingsComplete !== 'boolean') throw new Error('INVALID_SETTINGS');
  const scored = Object.fromEntries([...expectedGroups].map(group => [group, scoreAxes(group, value.axes[group])]));
  const url = new URL(value.article.url);
  return canonical({ ...value, article: { ...value.article, url: `${url.origin}${url.pathname}` },
    projectSettingsVersion: settings.version, scores: scored,
    decision: decide({ input: value, scores: scored, settings, purchaseMatch: matchPurchasedArticle(value.article, purchasedArticles) }) });
}
