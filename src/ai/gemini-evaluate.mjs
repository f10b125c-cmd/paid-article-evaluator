import { checkAiReadiness } from './check-readiness.mjs';
import { buildEvaluationRequest, promptVersion } from './evaluation-prompt.mjs';
import { validateAnalysis } from '../evaluation/validate-analysis.mjs';

export const geminiEndpoint = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const maxResponseBytes = 512_000;
const failed = (code, networkCalls = 0, extra = {}) => ({ status: 'failed', code, networkCalls, ...extra });

async function readJsonBounded(response) {
  if (!response.body) throw new Error('INVALID_API_RESPONSE');
  const reader = response.body.getReader(), chunks = []; let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponseBytes) { await reader.cancel(); throw new Error('API_RESPONSE_LIMIT'); }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally { reader.releaseLock(); }
}
function usageCounts(usage) {
  return Object.fromEntries(['total_input_tokens', 'total_output_tokens', 'total_thought_tokens', 'total_tokens']
    .map(key => [key, Number.isSafeInteger(usage?.[key]) && usage[key] >= 0 ? usage[key] : null]));
}

// APIエラー本文・キー・入力・未検証モデル出力は返さない。自動再試行とモデル切替は行わない。
export async function evaluateWithGemini({ context, config, env = process.env, quota, fetchImpl = globalThis.fetch, now = new Date().toISOString() }) {
  let settings, captured, request;
  try { settings = structuredClone(config); captured = structuredClone(context); } catch { return failed('INVALID_AI_INPUT'); }
  const key = typeof env?.GEMINI_API_KEY === 'string' ? env.GEMINI_API_KEY.trim() : undefined;
  const ready = checkAiReadiness(settings, { keyAvailable: Boolean(key), now });
  if (ready.status !== 'ready_for_connection_trial') return failed('AI_NOT_READY', 0, { reasonCodes: ready.reasonCodes });
  if (typeof key !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(key)) return failed('INVALID_API_KEY_FORMAT');
  try { request = buildEvaluationRequest(captured, settings); } catch { return failed('INVALID_CONTEXT'); }
  const body = JSON.stringify(request);
  // テキストのみの保守的な入力サイズ確認。countTokensによる厳密な測定ではない。
  if (Buffer.byteLength(body, 'utf8') + 4096 > settings.maxInputTokensPerRequest) return failed('INPUT_SIZE_LIMIT');
  if (!quota || typeof quota.reserve !== 'function') return failed('QUOTA_LEDGER_REQUIRED');
  let reservation;
  try { reservation = quota.reserve(settings, now); } catch { return failed('QUOTA_LEDGER_ERROR'); }
  if (reservation?.status !== 'reserved') return failed(reservation?.code ?? 'QUOTA_LEDGER_ERROR');
  let response;
  try {
    response = await fetchImpl(geminiEndpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(90_000),
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key }, body });
  } catch { return failed('API_NETWORK_OR_TIMEOUT', 1); }
  if (!response || !Number.isInteger(response.status)) return failed('API_RESPONSE_INVALID_OR_LIMIT', 1);
  if (!response.ok) {
    const code = response.status === 429 ? 'API_RATE_LIMIT' : [401, 403].includes(response.status) ? 'API_AUTH_OR_PERMISSION'
      : response.status === 400 ? 'API_REQUEST_REJECTED' : response.status === 404 ? 'API_MODEL_OR_ROUTE_NOT_FOUND'
        : response.status >= 500 ? 'API_TEMPORARILY_UNAVAILABLE' : 'API_HTTP_ERROR';
    try { await response.body?.cancel(); } catch { /* エラー本文を読まない。 */ }
    return failed(code, 1, { httpStatus: response.status });
  }
  let interaction;
  try { interaction = await readJsonBounded(response); } catch { return failed('API_RESPONSE_INVALID_OR_LIMIT', 1); }
  if (interaction?.status !== 'completed') return failed('API_OUTPUT_NOT_COMPLETED', 1);
  if (interaction.model !== settings.model || interaction.object !== 'interaction') return failed('API_RESPONSE_IDENTITY_MISMATCH', 1);
  const step = Array.isArray(interaction.steps) ? interaction.steps.findLast(item => item?.type === 'model_output') : null;
  if (!Array.isArray(step?.content) || !step.content.length || step.content.some(item => item?.type !== 'text' || typeof item.text !== 'string')) return failed('API_TEXT_OUTPUT_MISSING', 1);
  const text = step.content.map(item => item.text).join('');
  const checked = validateAnalysis(text, captured);
  if (checked.status !== 'valid') return failed('API_ANALYSIS_INVALID', 1, { validationCode: checked.code });
  return { status: 'completed', model: settings.model, promptVersion, analysis: checked.analysis,
    context: captured, warnings: checked.warnings, usage: usageCounts(interaction.usage), networkCalls: 1,
    billingVerification: 'user_declaration_only', quotaScope: 'this_app_only' };
}
