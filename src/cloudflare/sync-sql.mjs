import { createHash } from 'node:crypto';
import { reportSummary } from '../app/report-summary.mjs';
import { canonicalArticleUrl } from '../discovery/model.mjs';

const quote = value => {
  const text = String(value);
  if (text.includes('\0')) throw new Error('SQL_NUL_NOT_ALLOWED');
  return `'${text.replaceAll("'", "''")}'`;
};
const digest = value => createHash('sha256').update(value).digest('hex');

export function syncRecordPayload({ report, evaluationMarkdown, writingNoteMarkdown }) {
  const summaryJson = JSON.stringify(reportSummary(report)), reportJson = JSON.stringify(report);
  return { summaryJson, reportJson, fingerprint: digest([summaryJson, reportJson, evaluationMarkdown, writingNoteMarkdown].join('\0')) };
}

export function buildSyncBatch(records, settingsVersion, previous = {}) {
  if (!Number.isInteger(settingsVersion) || settingsVersion < 1) throw new Error('INVALID_SETTINGS_VERSION');
  const seenIds = new Set(), seenUrls = new Set(), next = {}, lines = [];
  for (const { report, evaluationMarkdown, writingNoteMarkdown } of records) {
    if (!report || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(report.id)
      || !['brain', 'note', 'tips'].includes(report.article?.site)
      || !/^https:\/\//.test(report.article?.url ?? '')
      || !report.scores || !report.decision || !report.axes
      || typeof evaluationMarkdown !== 'string' || !evaluationMarkdown.includes(report.article.url)
      || typeof writingNoteMarkdown !== 'string' || !writingNoteMarkdown.trim()) throw new Error('INVALID_SYNC_RECORD');
    const url = new URL(report.article.url);
    const host = { brain: 'brain-market.com', note: 'note.com', tips: 'tips.jp' }[report.article.site];
    if (url.hostname !== host || url.username || url.password || url.port) throw new Error('INVALID_SYNC_URL');
    if (seenIds.has(report.id) || seenUrls.has(report.article.url)) throw new Error('DUPLICATE_SYNC_RECORD');
    seenIds.add(report.id); seenUrls.add(report.article.url);
    const { summaryJson, reportJson, fingerprint } = syncRecordPayload({ report, evaluationMarkdown, writingNoteMarkdown });
    next[report.id] = fingerprint;
    if (previous[report.id] === fingerprint) continue;
    lines.push(`INSERT INTO reports (id, article_url, site, evaluated_at, summary_json, report_json, evaluation_md, writing_note_md)
VALUES (${[report.id, report.article.url, report.article.site, report.evaluatedAt, summaryJson, reportJson,
    evaluationMarkdown, writingNoteMarkdown].map(quote).join(', ')})
ON CONFLICT(id) DO UPDATE SET article_url=excluded.article_url, site=excluded.site,
  evaluated_at=excluded.evaluated_at, summary_json=excluded.summary_json,
  report_json=excluded.report_json, evaluation_md=excluded.evaluation_md,
  writing_note_md=excluded.writing_note_md;`);
  }
  if (previous._settingsVersion !== settingsVersion) lines.push(`INSERT INTO app_meta (key, value)
VALUES ('project_settings_version', ${quote(settingsVersion)})
ON CONFLICT(key) DO UPDATE SET value=excluded.value;`);
  return { sql: lines.length ? `${lines.join('\n')}\n` : '', changedReports: lines.length - Number(previous._settingsVersion !== settingsVersion),
    manifest: { ...next, _settingsVersion: settingsVersion } };
}

export function buildDiscoverySync(snapshot, previousFingerprint = null, key = 'latest_discovery') {
  if (key !== 'latest_discovery' && !/^discovery:\d{4}-\d{2}-\d{2}$/.test(key)) throw new Error('INVALID_DISCOVERY_KEY');
  if (!snapshot || snapshot.version !== 1 || typeof snapshot.observedAt !== 'string') return { sql: '', fingerprint: null, changed: false };
  for (const kind of ['new', 'popular']) {
    for (const site of ['brain', 'note', 'tips']) {
      const items = snapshot[kind]?.[site];
      if (!Array.isArray(items) || items.length > (kind === 'new' ? 50 : 8)) throw new Error('INVALID_DISCOVERY_SNAPSHOT');
      const seen = new Set();
      for (const item of items) {
        if (item.site !== site || canonicalArticleUrl(site, item.url) !== item.url
          || typeof item.title !== 'string' || !item.title.trim() || item.title.length > 300
          || typeof item.genre !== 'string' || item.genre.length > 40 || seen.has(item.url))
          throw new Error('INVALID_DISCOVERY_ITEM');
        seen.add(item.url);
      }
    }
  }
  const json = JSON.stringify(snapshot);
  if (json.length > 250_000) throw new Error('DISCOVERY_SNAPSHOT_TOO_LARGE');
  const fingerprint = digest(json);
  return { sql: fingerprint === previousFingerprint ? '' : `INSERT INTO app_meta (key, value)
VALUES (${quote(key)}, ${quote(json)})
ON CONFLICT(key) DO UPDATE SET value=excluded.value;\n`, fingerprint, changed: fingerprint !== previousFingerprint };
}
