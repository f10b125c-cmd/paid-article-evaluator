import { displayEvaluationMarkdown } from '../app/public/display-score.mjs';
import { applyReviewDecisionToView } from '../discovery/evaluation-queue.mjs';
import { canonicalFavoriteUrl } from '../discovery/model.mjs';

const security = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; manifest-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};
const idPattern = '[a-z0-9][a-z0-9_-]{0,79}';
const response = (body, status, contentType, extra = {}) => new Response(body, {
  status, headers: { ...security, 'Content-Type': contentType, ...extra },
});
const json = (value, status = 200) => response(JSON.stringify(value), status, 'application/json; charset=utf-8');
const encoder = new TextEncoder();
const publicIconPaths = new Set(['/favicon.svg', '/apple-touch-icon.png', '/icon-192.png', '/icon-512.png', '/site.webmanifest']);
const serveAsset = async (request, env) => {
  const asset = await env.ASSETS.fetch(request);
  const headers = new Headers(asset.headers);
  for (const [key, value] of Object.entries(security)) headers.set(key, value);
  return new Response(asset.body, { status: asset.status, headers });
};

const base64url = (bytes) => {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
};

const fromBase64url = (value) => {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
    + '='.repeat((4 - (value.length % 4)) % 4);
  const binary = atob(normalized);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
};

const hmac = async (value, secret) => {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  return { key, bytes: new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(value))) };
};

const makeSession = async (email, secret) => {
  const payload = `${email}|${Date.now() + 24 * 60 * 60 * 1000}`;
  const { bytes } = await hmac(payload, secret);
  return `${base64url(encoder.encode(payload))}.${base64url(bytes)}`;
};

const validSession = async (request, env) => {
  if (!env.SESSION_SECRET) return false;
  const cookies = request.headers.get('Cookie') || '';
  const token = cookies.split(';').map(item => item.trim())
    .find(item => item.startsWith('__Host-ae_session='))?.slice('__Host-ae_session='.length);
  if (!token) return false;
  const [payloadPart, signaturePart] = token.split('.');
  if (!payloadPart || !signaturePart) return false;
  try {
    const payload = new TextDecoder().decode(fromBase64url(payloadPart));
    const [email, expiresAt] = payload.split('|');
    if (email?.toLowerCase() !== env.ALLOWED_EMAIL.toLowerCase() || Number(expiresAt) < Date.now()) return false;
    const key = await crypto.subtle.importKey('raw', encoder.encode(env.SESSION_SECRET),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    return await crypto.subtle.verify('HMAC', key, fromBase64url(signaturePart), encoder.encode(payload));
  } catch { return false; }
};

const loginPage = (message = '') => response(`<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#176b52"><title>記事評価｜ログイン</title><link rel="icon" type="image/svg+xml" href="/favicon.svg"><link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png"><link rel="manifest" href="/site.webmanifest"><body><main><h1>記事評価</h1><p>登録したメールアドレスとアクセスコードを入力してください。</p>${message ? `<p role="alert">${message}</p>` : ''}<form method="post" action="/login"><p><label>メールアドレス<br><input type="email" name="email" autocomplete="email" required></label></p><p><label>アクセスコード<br><input type="password" name="code" autocomplete="current-password" required></label></p><button type="submit">ログイン</button></form></main></body></html>`, 200, 'text/html; charset=utf-8', {
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
});

export async function verifyAccess(_request, env, ctx) {
  if (typeof env.ALLOWED_EMAIL !== 'string' || !env.ALLOWED_EMAIL) return false;
  if (ctx?.access) {
    try {
      const identity = await ctx.access.getIdentity();
      if (typeof identity?.email === 'string'
        && identity.email.toLowerCase() === env.ALLOWED_EMAIL.toLowerCase()) return true;
    } catch { /* アプリ内ログインへフォールバック */ }
  }
  return validSession(_request, env);
}

export async function handleCloudflareRequest(request, env, ctx, authorize = verifyAccess) {
  // 配備直後にAccessが未設定でも、静的ファイルを含めて公開しない。
  if (!env.DB || !env.ASSETS || !env.ALLOWED_EMAIL)
    return response('Application setup incomplete', 503, 'text/plain; charset=utf-8');
  const path = new URL(request.url).pathname;
  if (request.method === 'GET' && publicIconPaths.has(path)) return serveAsset(request, env);
  if (path === '/login') {
    if (request.method === 'GET') return loginPage();
    if (request.method === 'POST') {
      if (!env.APP_ACCESS_CODE || !env.SESSION_SECRET) return response('Application login is not configured', 503, 'text/plain; charset=utf-8');
      const form = await request.formData();
      const email = String(form.get('email') || '').trim().toLowerCase();
      const code = String(form.get('code') || '');
      if (email !== env.ALLOWED_EMAIL.toLowerCase() || code !== env.APP_ACCESS_CODE) return loginPage('メールアドレスまたはアクセスコードが違います。');
      const session = await makeSession(email, env.SESSION_SECRET);
      return new Response(null, { status: 303, headers: {
        ...security,
        Location: '/',
        'Set-Cookie': `__Host-ae_session=${session}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=86400`,
      }});
    }
    return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
  }
  const authorized = await authorize(request, env, ctx);
  if (!authorized) {
    if (path === '/' || path === '/index.html') return loginPage();
    return response('Forbidden', 403, 'text/plain; charset=utf-8');
  }
  if (request.method === 'POST' && path === '/api/discovery/decision') {
    if (request.headers.get('Origin') !== new URL(request.url).origin)
      return json({ error: 'CROSS_ORIGIN_REQUEST' }, 403);
    if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/json'))
      return json({ error: 'JSON_REQUIRED' }, 415);
    const declaredLength = Number(request.headers.get('Content-Length') ?? 0);
    if (declaredLength > 4096) return json({ error: 'BODY_TOO_LARGE' }, 413);
    let payload;
    try {
      const body = await request.text();
      if (new TextEncoder().encode(body).byteLength > 4096) return json({ error: 'BODY_TOO_LARGE' }, 413);
      payload = JSON.parse(body);
    } catch { return json({ error: 'INVALID_JSON' }, 400); }
    if (typeof payload?.url !== 'string' || payload.url.length > 2048
      || !['needed', 'unneeded'].includes(payload.decision)) return json({ error: 'INVALID_REVIEW_DECISION' }, 400);
    const [snapshotRow, decisionRow] = await Promise.all([
      env.DB.prepare("SELECT value FROM app_meta WHERE key = 'latest_discovery'").first(),
      env.DB.prepare("SELECT value FROM app_meta WHERE key = 'review_decisions'").first(),
    ]);
    if (!snapshotRow?.value) return json({ error: 'CANDIDATE_NOT_FOUND' }, 404);
    let snapshot, decisions;
    try {
      snapshot = JSON.parse(snapshotRow.value);
      decisions = decisionRow?.value ? JSON.parse(decisionRow.value) : {};
      if (!decisions || typeof decisions !== 'object' || Array.isArray(decisions)) decisions = {};
    } catch { return json({ error: 'INVALID_STORED_DISCOVERY' }, 500); }
    const decidedAt = new Date().toISOString();
    try { applyReviewDecisionToView(snapshot, payload.url, payload.decision, decidedAt); }
    catch { return json({ error: 'CANDIDATE_NOT_AWAITING_REVIEW' }, 409); }
    decisions[payload.url] = { decision: payload.decision, decidedAt };
    await env.DB.batch([
      env.DB.prepare("INSERT INTO app_meta (key, value) VALUES ('latest_discovery', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(JSON.stringify(snapshot)),
      env.DB.prepare("INSERT INTO app_meta (key, value) VALUES ('review_decisions', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(JSON.stringify(decisions)),
    ]);
    return json({ queue: snapshot.queue, decidedAt });
  }
  if (path === '/api/favorites') {
    const favoritesKey = "SELECT value FROM app_meta WHERE key = 'favorites'";
    if (request.method === 'GET') {
      const row = await env.DB.prepare(favoritesKey).first();
      let favorites = [];
      try {
        const stored = row?.value ? JSON.parse(row.value) : [];
        if (Array.isArray(stored)) favorites = [...new Set(stored.map(canonicalFavoriteUrl).filter(Boolean))];
      } catch { return json({ error: 'INVALID_STORED_FAVORITES' }, 500); }
      return json({ favorites });
    }
    if (request.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
    if (request.headers.get('Origin') !== new URL(request.url).origin) return json({ error: 'CROSS_ORIGIN_REQUEST' }, 403);
    if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/json')) return json({ error: 'JSON_REQUIRED' }, 415);
    const declaredLength = Number(request.headers.get('Content-Length') ?? 0);
    if (declaredLength > 4096) return json({ error: 'BODY_TOO_LARGE' }, 413);
    let payload;
    try {
      const body = await request.text();
      if (new TextEncoder().encode(body).byteLength > 4096) return json({ error: 'BODY_TOO_LARGE' }, 413);
      payload = JSON.parse(body);
    } catch { return json({ error: 'INVALID_JSON' }, 400); }
    const canonicalUrl = canonicalFavoriteUrl(payload?.url);
    if (!canonicalUrl || typeof payload?.favorite !== 'boolean') return json({ error: 'INVALID_FAVORITE' }, 400);
    const row = await env.DB.prepare(favoritesKey).first();
    let favorites = [];
    try {
      const stored = row?.value ? JSON.parse(row.value) : [];
      if (Array.isArray(stored)) favorites = [...new Set(stored.map(canonicalFavoriteUrl).filter(Boolean))];
    } catch { return json({ error: 'INVALID_STORED_FAVORITES' }, 500); }
    const values = new Set(favorites);
    if (payload.favorite) values.add(canonicalUrl); else values.delete(canonicalUrl);
    if (values.size > 1000) return json({ error: 'TOO_MANY_FAVORITES' }, 413);
    const next = [...values];
    await env.DB.prepare("INSERT INTO app_meta (key, value) VALUES ('favorites', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .bind(JSON.stringify(next)).run();
    return json({ favorites: next });
  }
  if (request.method !== 'GET') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
  try {
    if (path === '/api/reports') {
      const [rows, meta] = await Promise.all([
        env.DB.prepare('SELECT summary_json FROM reports ORDER BY evaluated_at DESC LIMIT 10000').all(),
        env.DB.prepare("SELECT value FROM app_meta WHERE key = 'project_settings_version'").first(),
      ]);
      return json({ items: rows.results.map(row => JSON.parse(row.summary_json)),
        currentProjectSettingsVersion: meta ? Number(meta.value) : null });
    }
    if (path === '/api/discovery/batches') {
      const row = await env.DB.prepare("SELECT value FROM app_meta WHERE key = 'discovery_batches'").first();
      return json({ items: row ? JSON.parse(row.value) : [] });
    }
    if (path === '/api/discovery') {
      const date = new URL(request.url).searchParams.get('date');
      if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(`${date}T00:00:00Z`))
        || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date)) return json({ error: 'INVALID_BATCH_DATE' }, 400);
      const row = date ? await env.DB.prepare('SELECT value FROM app_meta WHERE key = ?').bind(`discovery:${date}`).first()
        : await env.DB.prepare("SELECT value FROM app_meta WHERE key = 'latest_discovery'").first();
      return json(row ? JSON.parse(row.value) : { version: 1, batchDate: date, observedAt: null,
        new: { brain: [], note: [], tips: [] }, popular: { brain: [], note: [], tips: [] }, stale: {}, sources: [] });
    }
    const match = path.match(new RegExp(`^/api/reports/(${idPattern})(?:/(evaluation|writing-note))?$`));
    if (match) {
      const column = match[2] === 'evaluation' ? 'evaluation_md'
        : match[2] === 'writing-note' ? 'writing_note_md' : 'report_json';
      const row = await env.DB.prepare(`SELECT ${column} AS content FROM reports WHERE id = ?`).bind(match[1]).first();
      if (!row) return json({ error: 'NOT_FOUND' }, 404);
      if (!match[2]) return response(row.content, 200, 'application/json; charset=utf-8');
      const file = `${match[1]}${match[2] === 'evaluation' ? '-evaluation' : ''}.md`;
      return response(match[2] === 'evaluation' ? displayEvaluationMarkdown(row.content) : row.content, 200, 'text/markdown; charset=utf-8',
        { 'Content-Disposition': `attachment; filename="${file}"` });
    }
    if (path.startsWith('/api/')) return json({ error: 'NOT_FOUND' }, 404);
    return serveAsset(request, env);
  } catch { return json({ error: 'SERVER_ERROR' }, 500); }
}

export default { fetch: (request, env, ctx) => handleCloudflareRequest(request, env, ctx) };
