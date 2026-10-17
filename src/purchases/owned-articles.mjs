import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const normalize = value => String(value ?? '').normalize('NFKC').toLocaleLowerCase('ja-JP')
  .replace(/[\p{P}\p{S}\s]/gu, '');
const canonicalUrl = value => {
  if (!value) return null;
  try {
    const url = new URL(value);
    return `${url.hostname}${url.pathname.replace(/\/+$/, '') || '/'}`;
  } catch { return null; }
};
const visiblePrefix = entry => normalize(entry.titleComplete ? entry.titleVisible
  : entry.titleVisible.replace(/(?:\.{2,}|…)+$/u, ''));
const authorPrefix = value => normalize(String(value).split(/[｜|、]/u, 1)[0].replace(/(?:\.{2,}|…)+$/u, ''));

export function matchPurchasedArticle(article, entries = []) {
  if (!article || !Array.isArray(entries)) return null;
  const url = canonicalUrl(article.url), title = normalize(article.title), author = normalize(article.author);
  for (const entry of entries) {
    if (entry.site !== article.site) continue;
    if (url && entry.articleUrl && url === canonicalUrl(entry.articleUrl))
      return { id: entry.id, status: 'owned', basis: 'url' };
  }
  for (const entry of entries) {
    if (entry.site !== article.site) continue;
    const prefix = visiblePrefix(entry), authorKey = authorPrefix(entry.authorVisible);
    if (prefix.length < 16 || authorKey.length < 2 || !author.startsWith(authorKey)) continue;
    if (entry.titleComplete ? title === prefix : title.startsWith(prefix))
      return { id: entry.id, status: 'possible', basis: 'title_author' };
  }
  return null;
}

export function withCurrentPurchaseStatus(report, entries = []) {
  const match = matchPurchasedArticle(report.article, entries);
  return { ...report, currentPurchaseStatus: match ? { status: match.status, basis: match.basis } : null };
}

export async function loadPurchasedArticles(baseDir) {
  let raw;
  try { raw = await readFile(join(baseDir, 'purchased-articles.json'), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error('INVALID_PURCHASE_INVENTORY'); }
  if (!data || data.version !== 1 || !Array.isArray(data.articles)) throw new Error('INVALID_PURCHASE_INVENTORY');
  const seen = new Set();
  for (const entry of data.articles) {
    if (!entry || typeof entry.id !== 'string' || seen.has(entry.id)
      || !['brain', 'note', 'tips'].includes(entry.site)
      || typeof entry.titleVisible !== 'string' || !entry.titleVisible.trim()
      || typeof entry.titleComplete !== 'boolean' || typeof entry.authorVisible !== 'string'
      || !entry.authorVisible.trim() || entry.articleUrl !== null && !canonicalUrl(entry.articleUrl))
      throw new Error('INVALID_PURCHASE_INVENTORY');
    seen.add(entry.id);
  }
  return data.articles;
}
