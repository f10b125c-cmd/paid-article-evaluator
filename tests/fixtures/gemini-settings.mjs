export const trialNow = '2026-09-19T01:00:00Z';
export const makeSettings = () => ({ provider: 'gemini', projectId: 'project-fiction', model: 'gemini-3.8-flash',
  keyEnvironmentVariable: 'GEMINI_API_KEY', freeOnly: true, billingTier: 'free',
  tierAndQuotaConfirmedAt: trialNow, freePricingConfirmedAt: trialNow,
  projectRpm: 5, projectInputTpm: 250000, projectRpd: 20,
  appRequestsPerMinute: 1, appRequestsPerDay: 10,
  maxInputTokensPerRequest: 100000, maxOutputTokensPerRequest: 32768 });
