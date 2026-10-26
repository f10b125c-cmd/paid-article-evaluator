export const reportSummary = report => ({
  id: report.id, formatVersion: report.formatVersion, article: report.article, evaluatedAt: report.evaluatedAt,
  summary: report.summary, scores: report.scores, decision: report.decision, source: report.source,
  warnings: report.warnings ?? null,
  currentPurchaseStatus: report.currentPurchaseStatus ?? null,
  projectSettingsVersion: report.projectSettingsVersion,
});
