export const reportSummary = report => ({
  id: report.id, article: report.article, evaluatedAt: report.evaluatedAt,
  summary: report.summary, scores: report.scores, decision: report.decision, source: report.source,
  currentPurchaseStatus: report.currentPurchaseStatus ?? null,
  projectSettingsVersion: report.projectSettingsVersion,
});
