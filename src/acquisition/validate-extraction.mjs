import { createHash } from 'node:crypto';

export const probeLimits = Object.freeze({ maxTextCharacters: 30_000, maxBlocks: 1_000 });

export function validateExtraction(raw) {
  if (raw?.status !== 'extracted') return { status: 'needs_confirmation', code: raw?.code ?? 'INVALID_EXTRACTION' };
  if (!Array.isArray(raw.blocks) || !raw.blocks.length || raw.blocks.some(block => typeof block !== 'string')) {
    return { status: 'needs_confirmation', code: 'EMPTY_OR_INVALID_TEXT' };
  }
  const text = raw.blocks.join('\n\n');
  if (!text.trim()) return { status: 'needs_confirmation', code: 'EMPTY_OR_INVALID_TEXT' };
  if (text.length > probeLimits.maxTextCharacters || raw.blocks.length > probeLimits.maxBlocks) {
    return { status: 'needs_confirmation', code: 'TEXT_LIMIT_EXCEEDED' };
  }
  const priceLabels = Array.isArray(raw.priceLabels) ? raw.priceLabels : [];
  const prices = priceLabels.map(label => {
    if (typeof label !== 'string' || !/^[¥￥]\s*(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(label)) return null;
    const yen = Number(label.replace(/[¥￥,\s]/g, ''));
    return Number.isSafeInteger(yen) && yen > 0 ? yen : null;
  });
  const uniquePrices = [...new Set(prices)];
  const priceYen = uniquePrices.length === 1 && uniquePrices[0] !== null ? uniquePrices[0] : null;
  // 本文を返さず、試験結果のメタ情報だけを出す。アプリのAI入力は別工程。
  return {
    status: raw.omittedUnits ? 'partial' : 'acquired',
    title: raw.title, site: raw.site, priceYen,
    priceStatus: priceYen === null ? 'unknown_or_ambiguous' : 'purchase_zone_confirmed',
    coverage: raw.coverage, textCharacters: text.length, blockCount: raw.blocks.length,
    textSha256: createHash('sha256').update(text).digest('hex'),
    imageCount: raw.imageCount, unloadedImageCount: raw.unloadedImageCount,
    omittedUnits: raw.omittedUnits, imageReading: 'not_implemented',
    omittedReasons: raw.omittedReasons,
    evidence: raw.evidence,
    purchaseDecision: 'not_evaluated',
  };
}
