import { canonicalArticleUrl } from './model.mjs';
import { evaluationCompletion } from '../reports/completion.mjs';

const sites = ['brain', 'note', 'tips'];
export const requiredFixFailureLimit = 5;

const retainedStatuses = new Set(['needs_review', 'ineligible', 'dismissed']);

const ineligibleReasons = {
  deleted: {
    detail: '記事URLのHTTP 404を確認したため、記事削除として評価対象外',
    resolution: 'article_deleted',
  },
  copy_guard_suspected: {
    detail: '公開本文の取得でCOPY_GUARD_SUSPECTEDを確認したため、安全のため評価対象外',
    resolution: 'copy_guard_suspected',
  },
};

export function markArticleIneligible(entry, reason, observedAt) {
  const definition = ineligibleReasons[reason];
  if (!definition) throw new Error('INVALID_INELIGIBLE_REASON');
  entry.status = 'ineligible';
  entry.ineligibleReason = reason;
  entry.ineligibleDetail = definition.detail;
  entry.ineligibleAt = observedAt;
  if (entry.processingBlocker) {
    entry.processingBlocker = { ...entry.processingBlocker, status: 'RESOLVED', resolution: definition.resolution };
    delete entry.processingBlocker.retryAfter;
  }
  return entry;
}
export const markArticleDeleted = (entry, observedAt) => markArticleIneligible(entry, 'deleted', observedAt);

export function markRepeatedFailureNeedsFix(entry) {
  const blocker = entry?.processingBlocker;
  if (!['pending', 'needs_review'].includes(entry?.status) || blocker?.status !== 'OPEN'
    || !Number.isSafeInteger(blocker.failureCount) || blocker.failureCount < requiredFixFailureLimit
    || !/^(?:STAGE|EVALUATE|RUN):[A-Z][A-Z0-9_]+$/.test(blocker.evidence ?? '')) return false;
  blocker.status = 'NEEDS_FIX';
  delete blocker.retryAfter;
  return true;
}

export function requeueNeedsFix(queue, evidence, now = new Date(), { includeOpen = false } = {}) {
  if (!/^(?:STAGE|EVALUATE|RUN):[A-Z][A-Z0-9_]+$/.test(evidence ?? '')) throw new Error('INVALID_REQUEUE_REASON');
  const retryAfter = new Date(now).toISOString();
  let count = 0;
  for (const entry of queue.items ?? []) {
    const blocker = entry.processingBlocker;
    const eligibleStatus = blocker?.status === 'NEEDS_FIX' || (includeOpen && blocker?.status === 'OPEN');
    if (!['pending', 'needs_review'].includes(entry.status) || !eligibleStatus || blocker.evidence !== evidence) continue;
    blocker.status = 'OPEN';
    blocker.failureCount = 0;
    blocker.retryAfter = retryAfter;
    blocker.requeuedAt = retryAfter;
    count++;
  }
  return count;
}

// 取得済み候補はテーマとの関連性にかかわらず評価対象にする。
export function refreshEvaluationQueue(previous, discovery, reports, runAt, { reportStates, batches = [] } = {}) {
  const reportByUrl = new Map(reports.map(report => [report.article.url, report]));
  const historyUrls = kind => new Set(batches.flatMap(batch => sites.flatMap(site =>
    batch.stale?.[`${site}_${kind}`] ? [] : (batch[kind]?.[site] ?? []).map(article => article.url))));
  const knownNew = historyUrls('new'), knownPopular = historyUrls('popular');
  const entries = new Map();
  const currentUrls = new Set();
  const currentNewUrls = new Set();
  for (const entry of previous?.items ?? []) {
    if (!sites.includes(entry.site) || canonicalArticleUrl(entry.site, entry.url) !== entry.url) continue;
    const normalized = { ...entry,
      seenAsNew: entry.seenAsNew === true || entry.currentNew === true || knownNew.has(entry.url),
      seenAsPopular: entry.seenAsPopular === true || (entry.currentBatch === true && entry.currentNew === false) || knownPopular.has(entry.url) };
    entries.set(entry.url, normalized);
  }
  for (const site of sites) {
    for (const kind of ['new', 'popular']) {
      if (discovery?.stale?.[`${site}_${kind}`]) continue;
      for (const article of discovery?.[kind]?.[site] ?? []) {
        if (canonicalArticleUrl(site, article.url) !== article.url) continue;
        currentUrls.add(article.url);
        if (kind === 'new') currentNewUrls.add(article.url);
        const old = entries.get(article.url);
        entries.set(article.url, {
          ...old, site, url: article.url, title: article.title, genre: article.genre,
          priceJPY: article.priceJPY ?? old?.priceJPY ?? null,
          firstSeenAt: old?.firstSeenAt ?? article.firstSeenAt ?? runAt,
          lastListedAt: article.lastSeenAt ?? article.observedAt ?? runAt,
          seenAsNew: old?.seenAsNew === true || kind === 'new',
          seenAsPopular: old?.seenAsPopular === true || kind === 'popular',
          status: retainedStatuses.has(old?.status) ? old.status : 'pending',
        });
      }
    }
  }
  for (const entry of entries.values()) {
    const report = reportByUrl.get(entry.url);
    entry.currentBatch = currentUrls.has(entry.url);
    entry.currentNew = currentNewUrls.has(entry.url);
    if (report && report.article.site === entry.site) {
      const saved = reportStates?.get(report.id);
      const completion = evaluationCompletion(report, reportStates ? {
        artifactsComplete: saved?.artifactsComplete === true, revisionInProgress: saved?.revisionInProgress === true,
      } : {});
      entry.reportId = report.id;
      entry.evaluatedAt = report.evaluatedAt;
      entry.completionReasons = completion.reasons;
      // 明示的な対象外・利用者の不要判断は、過去の部分評価で取り消さない。
      if (!['ineligible', 'dismissed'].includes(entry.status)) entry.status = completion.complete ? 'evaluated' : 'pending';
    } else if (!['ineligible', 'dismissed'].includes(entry.status) && (entry.status === 'evaluated' || entry.reportId)) {
      // 保存済みレポートを確認できないときは完了扱いを続けない。
      entry.status = 'pending'; delete entry.reportId; delete entry.evaluatedAt;
      entry.completionReasons = ['REPORT_MISSING'];
    }
    const recoveredExclusion = {
      'STAGE:HTTP_404': 'deleted',
      'STAGE:COPY_GUARD_SUSPECTED': 'copy_guard_suspected',
    }[entry.processingBlocker?.evidence];
    if (['pending', 'needs_review'].includes(entry.status) && recoveredExclusion
      && entry.processingBlocker?.source === 'execution_error')
      markArticleIneligible(entry, recoveredExclusion, entry.processingBlocker.observedAt ?? runAt);
    else markRepeatedFailureNeedsFix(entry);
  }
  const items = [...entries.values()].sort((a, b) => {
    const rank = { pending: 0, ineligible: 1, evaluated: 2 };
    return (rank[a.status] ?? 3) - (rank[b.status] ?? 3)
      || a.firstSeenAt.localeCompare(b.firstSeenAt) || sites.indexOf(a.site) - sites.indexOf(b.site);
  });
  return { version: 1, updatedAt: runAt, items };
}

export function queueCounts(queue) {
  const counts = Object.fromEntries(sites.map(site => [site, { pending: 0, needs_review: 0, evaluated: 0, ineligible: 0, dismissed: 0 }]));
  for (const item of queue.items) if (counts[item.site]?.[item.status] !== undefined) counts[item.site][item.status]++;
  return counts;
}

export function nextPending(queue, limit = 10) {
  // 媒体をまたいで新着を先に選ぶ。来歴不明の旧候補を新着と断定しない。
  const priority = item => item.currentNew ? 0 : item.seenAsNew ? 1 : item.currentBatch || item.seenAsPopular ? 3 : 2;
  const next = [];
  for (let rank = 0; rank <= 3 && next.length < limit; rank++) {
    const groups = sites.map(site => queue.items.filter(item => item.site === site && priority(item) === rank
      && ['pending', 'needs_review'].includes(item.status) && item.processingBlocker?.status !== 'NEEDS_FIX').sort((a, b) =>
      (rank === 2 ? Number(Boolean(a.reportId)) - Number(Boolean(b.reportId)) : 0) || a.firstSeenAt.localeCompare(b.firstSeenAt)));
    while (next.length < limit && groups.some(group => group.length)) {
      for (const group of groups) {
        if (next.length === limit) break;
        if (group.length) next.push(group.shift());
      }
    }
  }
  return next;
}

export function queueView(queue, discovery) {
  const counts = queueCounts(queue);
  const byUrl = new Map(queue.items.map(item => [item.url, item]));
  const current = Object.fromEntries(sites.flatMap(site => ['new', 'popular'].flatMap(kind => discovery?.[kind]?.[site] ?? [])).map(article => {
    const entry = byUrl.get(article.url);
    return [article.url, entry ? { status: entry.status,
      ...(entry.status === 'ineligible' && entry.ineligibleReason ? { reason: entry.ineligibleReason } : {}),
      ...(entry.status === 'needs_review' && entry.reviewReason ? { reason: entry.reviewReason } : {}) }
      : { status: 'pending' }];
  }));
  return {
    pending: Object.values(counts).reduce((sum, site) => sum + site.pending, 0),
    needsReview: Object.values(counts).reduce((sum, site) => sum + site.needs_review, 0),
    evaluated: Object.values(counts).reduce((sum, site) => sum + site.evaluated, 0),
    ineligible: Object.values(counts).reduce((sum, site) => sum + site.ineligible, 0),
    dismissed: Object.values(counts).reduce((sum, site) => sum + site.dismissed, 0),
    current,
    reviewItems: queue.items.filter(item => item.status === 'needs_review').map(({ site, url, title, genre, priceJPY, firstSeenAt, lastListedAt, reviewReason }) =>
      ({ site, url, title, genre, priceJPY, firstSeenAt, lastListedAt, reason: reviewReason ?? 'タイトルから対象テーマを確認できません' })),
  };
}

export function applyReviewDecision(queue, url, decision, decidedAt) {
  if (!['needed', 'unneeded'].includes(decision)) throw new Error('INVALID_REVIEW_DECISION');
  const target = queue.items.find(item => item.url === url);
  if (!target || !['pending', 'needs_review'].includes(target.status)) throw new Error('CANDIDATE_NOT_AWAITING_REVIEW');
  target.status = decision === 'needed' ? 'pending' : 'dismissed';
  target.userDecision = decision;
  target.userDecidedAt = decidedAt;
  return target;
}

export function applyReviewDecisionToView(discovery, url, decision, decidedAt) {
  if (!['needed', 'unneeded'].includes(decision)) throw new Error('INVALID_REVIEW_DECISION');
  const queue = discovery?.queue;
  const target = queue?.reviewItems?.find(item => item.url === url);
  if (!target || queue.current?.[url]?.status !== 'needs_review') throw new Error('CANDIDATE_NOT_AWAITING_REVIEW');
  const status = decision === 'needed' ? 'pending' : 'dismissed';
  queue.reviewItems = queue.reviewItems.filter(item => item.url !== url);
  queue.current[url] = { status, userDecision: decision, userDecidedAt: decidedAt };
  queue.needsReview = Math.max(0, (queue.needsReview ?? 1) - 1);
  if (decision === 'needed') queue.pending = (queue.pending ?? 0) + 1;
  else queue.dismissed = (queue.dismissed ?? 0) + 1;
  return discovery;
}
