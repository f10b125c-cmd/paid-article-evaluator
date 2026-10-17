export function previousTokyoDay(now = new Date()) {
  return new Date(new Date(now).getTime() + 9 * 3600_000 - 86400_000).toISOString().slice(0, 10);
}
export function articleEvaluationState(item, report, discovery) {
  if (discovery?.stale?.[`${item.site}_new`] === true) return 'stale';
  const state = discovery?.queue?.current?.[item.url];
  if (state?.status === 'ineligible') return 'ineligible';
  if (state?.status === 'dismissed') return 'dismissed';
  if (!report) return 'pending';
  if (report.source?.scopeStatus !== 'verified_public' || report.source?.unreadImageCount !== 0) return 'partial';
  if (state?.status !== 'evaluated' || state.synced !== true) return 'unverified';
  return 'complete';
}
export function summarizeBatch(items, reports, discovery) {
  const counts = { complete: 0, partial: 0, pending: 0, unverified: 0, ineligible: 0, dismissed: 0, stale: 0 };
  for (const item of items) counts[articleEvaluationState(item, reports.get(item.url), discovery)]++;
  return { ...counts, total: items.length - counts.stale, unfinished: counts.partial + counts.pending + counts.unverified };
}
