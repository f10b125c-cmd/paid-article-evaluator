// 接続前の設定確認のみ。キーの値・外部通信・利用枠の予約は扱わない。
export const freeModelCandidates = Object.freeze(['gemini-3.8-flash', 'gemini-3.7-flash']);
export const candidatePricingCheckedAt = '2026-09-19';
const keys = ['provider', 'projectId', 'model', 'keyEnvironmentVariable', 'freeOnly', 'billingTier',
  'tierAndQuotaConfirmedAt', 'freePricingConfirmedAt', 'projectRpm', 'projectInputTpm', 'projectRpd',
  'appRequestsPerMinute', 'appRequestsPerDay', 'maxInputTokensPerRequest', 'maxOutputTokensPerRequest'];

export function checkAiReadiness(config, { keyAvailable, now }) {
  const result = reasons => ({ status: reasons.length ? 'not_ready' : 'ready_for_connection_trial',
    reasonCodes: reasons, networkCalls: 0,
    billingVerification: 'user_declaration_only', quotaReservation: 'not_reserved_by_preflight' });
  if (!config || typeof config !== 'object' || Array.isArray(config)
    || Object.keys(config).length !== keys.length || keys.some(key => !Object.hasOwn(config, key))) return result(['INVALID_AI_CONFIG']);
  const reasons = [];
  if (config.provider !== 'gemini') reasons.push('PROVIDER_NOT_SUPPORTED');
  if (typeof config.projectId !== 'string' || !/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(config.projectId)) reasons.push('PROJECT_NOT_CONFIGURED');
  if (config.freeOnly !== true) reasons.push('FREE_ONLY_REQUIRED');
  if (config.billingTier !== 'free') reasons.push('FREE_TIER_NOT_CONFIRMED');
  if (!freeModelCandidates.includes(config.model)) reasons.push('FREE_MODEL_NOT_CONFIRMED');
  if (config.keyEnvironmentVariable !== 'GEMINI_API_KEY') reasons.push('KEY_VARIABLE_NOT_SUPPORTED');
  if (keyAvailable !== true) reasons.push('API_KEY_NOT_CONFIGURED');
  const currentMs = typeof now === 'string' ? Date.parse(now) : NaN;
  for (const key of ['tierAndQuotaConfirmedAt', 'freePricingConfirmedAt']) {
    const confirmedMs = typeof config[key] === 'string' ? Date.parse(config[key]) : NaN;
    if (!Number.isFinite(currentMs) || !Number.isFinite(confirmedMs) || currentMs < confirmedMs
      || currentMs - confirmedMs > 86_400_000) reasons.push(key === 'tierAndQuotaConfirmedAt' ? 'TIER_QUOTA_RECHECK_REQUIRED' : 'PRICING_RECHECK_REQUIRED');
  }
  const numericKeys = keys.filter(key => key !== 'projectId' && (key.startsWith('project') || key.startsWith('app') || key.startsWith('max')));
  for (const key of numericKeys) if (!Number.isSafeInteger(config[key]) || config[key] <= 0) reasons.push('LIMIT_NOT_CONFIGURED');
  if (!reasons.includes('LIMIT_NOT_CONFIGURED') && (config.appRequestsPerMinute > config.projectRpm
    || config.appRequestsPerDay > config.projectRpd || config.maxInputTokensPerRequest > config.projectInputTpm)) reasons.push('APP_LIMIT_EXCEEDS_PROJECT_QUOTA');
  return result([...new Set(reasons)]);
}
