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
