import { createServer } from 'node:http';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listReports, loadReportStates, readReport, readWritingNote, readEvaluationMarkdown } from '../reports/report-store.mjs';
import { reportSummary } from './report-summary.mjs';
import { loadPurchasedArticles, withCurrentPurchaseStatus } from '../purchases/owned-articles.mjs';
import { applyReviewDecision, queueView, refreshEvaluationQueue } from '../discovery/evaluation-queue.mjs';
import { displayEvaluationMarkdown } from './public/display-score.mjs';
import { canonicalFavoriteUrl } from '../discovery/model.mjs';
import { readBatch, listBatches, validBatchDate, readJSON } from '../operations/batches.mjs';
import { syncRecordPayload } from '../cloudflare/sync-sql.mjs';
import { readProjectSettings, updateComparisonSettings, writeProjectSettings } from '../project/project-settings.mjs';

const publicDir = join(dirname(fileURLToPath(import.meta.url)), 'public'), defaultDataDir = resolve('.app-data');
const defaultSettingsPath = resolve('config/project-evaluation.json');
const port = Number(process.env.PORT ?? 4173), host = '127.0.0.1';
const json = (response, status, value) => { response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(value)); };
const security = { 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; manifest-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'", 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };

async function readJsonBody(request, maxBytes = 4096) {
  let body = '';
  if (typeof request.text === 'function') body = await request.text();
  else for await (const chunk of request) {
    body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    if (Buffer.byteLength(body) > maxBytes) throw new Error('BODY_TOO_LARGE');
  }
  if (Buffer.byteLength(body) > maxBytes) throw new Error('BODY_TOO_LARGE');
  return JSON.parse(body);
}

export async function handleRequest(request, response, dataDir = defaultDataDir, settingsPath = defaultSettingsPath) {
    Object.entries(security).forEach(([key, value]) => response.setHeader(key, value));
    const url = new URL(request.url, 'http://localhost');
    try {
      if (url.pathname === '/api/project-settings') {
        if (request.method === 'GET') return json(response, 200, await readProjectSettings(settingsPath));
        if (request.method !== 'POST') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' });
        const expectedOrigin = `http://${request.headers?.host || 'localhost'}`;
        if (request.headers?.origin !== expectedOrigin) return json(response, 403, { error: 'CROSS_ORIGIN_REQUEST' });
        if (!request.headers?.['content-type']?.toLowerCase().startsWith('application/json'))
          return json(response, 415, { error: 'JSON_REQUIRED' });
        let payload;
        try { payload = await readJsonBody(request, 16_000); }
        catch { return json(response, 400, { error: 'INVALID_JSON' }); }
        try {
          const next = updateComparisonSettings(await readProjectSettings(settingsPath), payload);
          return json(response, 200, await writeProjectSettings(settingsPath, next));
        } catch { return json(response, 400, { error: 'INVALID_PROJECT_SETTINGS' }); }
      }
      if (url.pathname === '/api/favorites') {
        const favoritesPath = join(dataDir, 'favorites.json');
        const readFavorites = async () => {
          try {
            const saved = JSON.parse(await readFile(favoritesPath, 'utf8'));
            return Array.isArray(saved) ? [...new Set(saved.map(canonicalFavoriteUrl).filter(Boolean))] : [];
          } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
        };
        if (request.method === 'GET') return json(response, 200, { favorites: await readFavorites() });
        if (request.method !== 'POST') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' });
        const expectedOrigin = `http://${request.headers?.host || 'localhost'}`;
        if (request.headers?.origin !== expectedOrigin) return json(response, 403, { error: 'CROSS_ORIGIN_REQUEST' });
        if (!request.headers?.['content-type']?.toLowerCase().startsWith('application/json')) return json(response, 415, { error: 'JSON_REQUIRED' });
        let payload;
        try { payload = await readJsonBody(request); }
        catch { return json(response, 400, { error: 'INVALID_JSON' }); }
        const canonicalUrl = canonicalFavoriteUrl(payload?.url);
        if (!canonicalUrl || typeof payload?.favorite !== 'boolean') return json(response, 400, { error: 'INVALID_FAVORITE' });
        const favorites = new Set(await readFavorites());
        if (payload.favorite) favorites.add(canonicalUrl); else favorites.delete(canonicalUrl);
        if (favorites.size > 1000) return json(response, 413, { error: 'TOO_MANY_FAVORITES' });
        await mkdir(dataDir, { recursive: true, mode: 0o700 });
        const temporary = `${favoritesPath}.tmp-${process.pid}`;
        await writeFile(temporary, `${JSON.stringify([...favorites])}\n`, { mode: 0o600 });
        await rename(temporary, favoritesPath);
        return json(response, 200, { favorites: [...favorites] });
      }
      if (url.pathname === '/api/discovery/decision' && request.method === 'POST') {
        const payload = await readJsonBody(request);
        if (typeof payload.url !== 'string' || payload.url.length > 2048 || !['needed', 'unneeded'].includes(payload.decision))
          return json(response, 400, { error: 'INVALID_REVIEW_DECISION' });
        const queuePath = join(dataDir, 'discovery', 'evaluation-queue.json');
        let queue;
        try { queue = JSON.parse(await readFile(queuePath, 'utf8')); }
        catch (error) { if (error.code === 'ENOENT') return json(response, 404, { error: 'CANDIDATE_NOT_FOUND' }); throw error; }
        try { applyReviewDecision(queue, payload.url, payload.decision, new Date().toISOString()); }
        catch { return json(response, 409, { error: 'CANDIDATE_NOT_AWAITING_REVIEW' }); }
        const directory = join(dataDir, 'discovery');
        const temporary = `${queuePath}.tmp-${process.pid}`;
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(temporary, `${JSON.stringify(queue, null, 2)}\n`, { mode: 0o600 });
        await rename(temporary, queuePath);
        let state = { latest: { new: { brain: [], note: [], tips: [] } } };
        try { state = JSON.parse(await readFile(join(directory, 'state.json'), 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        return json(response, 200, { queue: queueView(queue, state.latest) });
      }
      if (request.method !== 'GET') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' });
      if (url.pathname === '/api/reports') {
        const [reports, settingsText, purchasedArticles] = await Promise.all([
          listReports(dataDir), readFile(resolve('config/project-evaluation.json'), 'utf8'), loadPurchasedArticles(dataDir)]);
        return json(response, 200, { items: reports.map(report => reportSummary(withCurrentPurchaseStatus(report, purchasedArticles))),
          currentProjectSettingsVersion: JSON.parse(settingsText).version });
      }
      if (url.pathname === '/api/discovery/batches') {
        return json(response, 200, { items: (await listBatches(dataDir)).map(b => ({ date: b.batchDate, observedAt: b.observedAt })) });
      }
      if (url.pathname === '/api/discovery') {
        try {
          const state = JSON.parse(await readFile(join(dataDir, 'discovery', 'state.json'), 'utf8'));
          const date = url.searchParams.get('date');
          if (date && !validBatchDate(date)) return json(response, 400, { error: 'INVALID_BATCH_DATE' });
          const snapshot = date ? await readBatch(date, dataDir) : state.latest;
          if (!snapshot) return json(response, 200, { version: 1, batchDate: date, observedAt: null,
            new: { brain: [], note: [], tips: [] }, popular: { brain: [], note: [], tips: [] }, stale: {}, sources: [] });
          let queue = null;
          try { queue = JSON.parse(await readFile(join(dataDir, 'discovery', 'evaluation-queue.json'), 'utf8')); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
          const reports = await listReports(dataDir), states = await loadReportStates(reports, dataDir);
          const view = queueView(refreshEvaluationQueue(queue, snapshot, reports, new Date().toISOString(), { reportStates: states }), snapshot);
          const [manifest, purchased] = await Promise.all([readJSON(resolve('.codex-runtime/cloudflare/sync-manifest.json'), {}), loadPurchasedArticles(dataDir)]);
          const byUrl = new Map(reports.map(report => [report.article.url, report]));
          for (const [url, item] of Object.entries(view.current)) {
            const report = byUrl.get(url);
            item.synced = false;
            if (!report || !manifest._verified?.[report.id]) continue;
            const [evaluationMarkdown, writingNoteMarkdown] = await Promise.all([
              readEvaluationMarkdown(report.id, dataDir), readWritingNote(report.id, dataDir)]);
            item.synced = manifest._verified[report.id] === syncRecordPayload({ report: withCurrentPurchaseStatus(report, purchased),
              evaluationMarkdown, writingNoteMarkdown }).fingerprint;
          }
          return json(response, 200, { ...snapshot, queue: view });
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          return json(response, 200, { version: 1, observedAt: null, new: { brain: [], note: [], tips: [] }, popular: { brain: [], note: [], tips: [] }, stale: {}, sources: [] });
        }
      }
      const detail = url.pathname.match(/^\/api\/reports\/([a-z0-9][a-z0-9_-]{0,79})$/);
      if (detail) {
        const [report, purchasedArticles] = await Promise.all([readReport(detail[1], dataDir), loadPurchasedArticles(dataDir)]);
        return report ? json(response, 200, withCurrentPurchaseStatus(report, purchasedArticles)) : json(response, 404, { error: 'NOT_FOUND' });
      }
      const evaluation = url.pathname.match(/^\/api\/reports\/([a-z0-9][a-z0-9_-]{0,79})\/evaluation$/);
      if (evaluation) {
        const markdown = await readEvaluationMarkdown(evaluation[1], dataDir);
        if (markdown === null) return json(response, 404, { error: 'NOT_FOUND' });
        response.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': `attachment; filename="${evaluation[1]}-evaluation.md"` });
        return response.end(displayEvaluationMarkdown(markdown));
      }
      const note = url.pathname.match(/^\/api\/reports\/([a-z0-9][a-z0-9_-]{0,79})\/writing-note$/);
      if (note) {
        const markdown = await readWritingNote(note[1], dataDir); if (markdown === null) return json(response, 404, { error: 'NOT_FOUND' });
        response.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': `attachment; filename="${note[1]}.md"` }); return response.end(markdown);
      }
      const files = { '/': 'index.html', '/app.mjs': 'app.mjs', '/batch-view.mjs': 'batch-view.mjs', '/date-groups.mjs': 'date-groups.mjs', '/sort-cards.mjs': 'sort-cards.mjs', '/display-score.mjs': 'display-score.mjs', '/style.css': 'style.css', '/axis-labels.mjs': '../../evaluation/axis-labels.mjs', '/favicon.svg': 'favicon.svg', '/apple-touch-icon.png': 'apple-touch-icon.png', '/icon-192.png': 'icon-192.png', '/icon-512.png': 'icon-512.png', '/site.webmanifest': 'site.webmanifest' };
      if (!Object.hasOwn(files, url.pathname)) return json(response, 404, { error: 'NOT_FOUND' });
      const file = url.pathname === '/axis-labels.mjs' ? resolve(publicDir, files[url.pathname]) : join(publicDir, files[url.pathname]);
      const types = { '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json; charset=utf-8' };
      response.writeHead(200, { 'Content-Type': types[extname(file)], 'Cache-Control': 'no-store' }); response.end(await readFile(file));
    } catch { json(response, 500, { error: 'SERVER_ERROR' }); }
}
export function makeServer(dataDir = defaultDataDir, settingsPath = defaultSettingsPath) {
  return createServer((request, response) => handleRequest(request, response, dataDir, settingsPath));
}
if (process.argv[1] === fileURLToPath(import.meta.url)) makeServer().listen(port, host, () => console.log(`http://${host}:${port}`));
