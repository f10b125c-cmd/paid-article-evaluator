import { createHash } from 'node:crypto';
import { isIP } from 'node:net';

// 固定URLの研究用。任意URL入力やDNS再束縛への本番用防御はT-008で別途実装。
export function requestAllowed({ url: value, method, mainNavigation }, fixedUrl, allowedMainNavigationOrigins = []) {
  let url;
  try { url = new URL(value); } catch { return false; }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')
    || !['GET', 'HEAD'].includes(method) || isIP(host) || host.startsWith('[')
    || !host.includes('.') || /\.(?:localhost|local|internal|test|invalid)$/.test(host)) return false;
  if (mainNavigation) {
    const fixed = new URL(fixedUrl);
    const explicitlyAllowedRedirect = allowedMainNavigationOrigins.includes(url.origin)
      && url.pathname === fixed.pathname;
    if (url.href !== fixed.href && !explicitlyAllowedRedirect) return false;
  }
  return true;
}

// Used only by read-public-candidate's fresh anonymous browser context.
// note initializes its anonymous viewer using these two POSTs. No article API,
// arbitrary GraphQL, mutation, subscription, tracking PUT, or signed-in state.
const anonymousViewerDocumentShas = new Set([
  'd9554249d8f102238a9b59b39eabd51ce7e88e1cfec98510bf6bf3697ab21a96',
  // Reviewed 2026-12-16: the only change is the Viewer.proPlanTier field.
  '667591ca5c89453a680cf5759e41b9ed248c76c3b9f2cb8d65d99e085faae95d',
]);
export function publicReaderRequestAllowed(request, fixedUrl, allowedOrigins = [], { freshAnonymousContext = false } = {}) {
  if (requestAllowed(request, fixedUrl, allowedOrigins)) return true;
  if (!freshAnonymousContext || request.method !== 'POST' || request.mainNavigation) return false;
  let article; try { article = new URL(fixedUrl); } catch { return false; }
  if (article.origin !== 'https://note.com' || !/^\/[^/]+\/n\/n[a-f0-9]+$/.test(article.pathname)) return false;
  if (request.url === 'https://note.com/api/v3/graphql/auth') return !request.body;
  if (request.url !== 'https://graphql.note.com/graphql' || typeof request.body !== 'string' || request.body.length > 20_000) return false;
  let document; try { document = JSON.parse(request.body); } catch { return false; }
  if (!document || Array.isArray(document) || document.operationName !== 'ViewerQuery' || typeof document.query !== 'string'
    || Object.keys(document).some(key => !['query', 'operationName', 'variables', 'extensions'].includes(key))
    || !document.variables || Array.isArray(document.variables) || typeof document.variables !== 'object'
    || Object.keys(document.variables).length) return false;
  const digest = createHash('sha256').update(document.query).digest('hex');
  if (!anonymousViewerDocumentShas.has(digest)) return false;
  if (document.extensions !== undefined) {
    const extensions = document.extensions;
    if (!extensions || typeof extensions !== 'object' || Array.isArray(extensions)
      || Object.keys(extensions).some(key => !['persistedQuery', 'clientLibrary'].includes(key))) return false;
    const client = extensions.clientLibrary;
    if (client !== undefined && (!client || typeof client !== 'object' || Array.isArray(client)
      || Object.keys(client).some(key => !['name', 'version'].includes(key))
      || typeof client.name !== 'string' || !/^[a-zA-Z0-9@/._-]{1,100}$/.test(client.name)
      || typeof client.version !== 'string' || !/^[0-9][a-zA-Z0-9.+_-]{0,40}$/.test(client.version))) return false;
    const persisted = extensions.persistedQuery;
    if (persisted && (persisted.version !== 1 || persisted.sha256Hash !== digest
      || Object.keys(persisted).some(key => !['version', 'sha256Hash'].includes(key)))) return false;
  }
  return true;
}
