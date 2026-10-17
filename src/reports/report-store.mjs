import { mkdir, open, readFile, readdir, link, unlink, rename, stat } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { validateAndBuildReport } from './codex-report.mjs';
import { axisLabels, groupLabels } from '../evaluation/axis-labels.mjs';
import { loadPurchasedArticles } from '../purchases/owned-articles.mjs';
import { evaluationCompletion } from './completion.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const safeReportName = name => /^[a-z0-9][a-z0-9_-]{0,79}\.json$/.test(name);
const escapeMarkdown = value => String(value).replace(/[\\`*_[\]{}()#+!|]/g, '\\$&');
const decisionLabel = Object.freeze({ buy: '購入推奨', hold: '保留', skip: '見送り' });
export function renderEvaluationMarkdown(report) {
  const score = key => report.scores[key].score === null ? '未評価' : report.scores[key].score.toFixed(1);
  const price = report.source.priceJPY === null ? '未確認' : `${report.source.priceJPY.toLocaleString('ja-JP')}円`;
  const axisDetails = ['Q', 'F', 'M'].map(group => `### ${group} ${groupLabels[group]}（${score(group)}点）\n\n${Object.entries(report.axes[group]).map(([id, item]) => `#### ${id} ${axisLabels[id]}：${item.score === null ? '未評価' : `${item.score}/4点`}\n\n${escapeMarkdown(item.reason.trim())}`).join('\n\n')}`).join('\n\n');
  return `# 記事評価：${escapeMarkdown(report.article.title)}

- 評価対象：公開無料部分のみ。有料部分は未読
- 元記事URL：${report.article.url}
- 評価日時：${report.evaluatedAt}
- Q 記事品質：${score('Q')}点
- F プロジェクト適合：${score('F')}点
- M 販売設計：${score('M')}点
- 購入判断：${decisionLabel[report.decision.recommendation] ?? '判定対象外'}
- 判定理由コード：${report.decision.reasons.join('、')}
- 評価時の価格：${price}（現在の価格は元記事で再確認）

## 要約

${escapeMarkdown(report.summary)}

## 項目別の採点と評価

各項目は0〜4点。未評価は0点として扱わず、Q・F・Mの集計から除外します。以下の文章は確認できた無料部分と登録済みのプロジェクト情報に基づきます。

${axisDetails}

${report.reportMarkdown.trim()}
`;
}
function urlKey(value) {
  const url = new URL(value);
  return digest(`${url.hostname}${url.pathname.replace(/\/+$/, '') || '/'}`);
}
async function writeExclusive(path, content) {
  const temp = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temp, 'wx', 0o600);
  try { await handle.writeFile(content, 'utf8'); await handle.sync(); } finally { await handle.close(); }
  try { await link(temp, path); } finally { await unlink(temp).catch(() => {}); }
}
async function writeOrReuse(path, content) {
  try { await writeExclusive(path, content); return 'saved'; }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (digest(await readFile(path, 'utf8')) !== digest(content)) throw new Error('CONTENT_CONFLICT');
    return 'reused';
  }
}
async function replaceAtomically(path, content) {
  const temp = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temp, 'wx', 0o600);
  try {
    try { await handle.writeFile(content, 'utf8'); await handle.sync(); } finally { await handle.close(); }
    await rename(temp, path);
  } finally { await unlink(temp).catch(() => {}); }
}
async function optionalRead(path) {
  try { return await readFile(path, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function repairMissing(path, content) {
  if (await optionalRead(path) === null) await writeOrReuse(path, content);
}
async function readIndex(path) {
  const value = JSON.parse(await readFile(path, 'utf8'));
  if (!value || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(value.id)) throw new Error('URL_INDEX_CORRUPT');
  return value;
}
async function ensureUrlIndex(baseDir, reportsDir) {
  const indexDir = join(baseDir, 'url-index'), readyPath = join(indexDir, '.ready-v1');
  await mkdir(indexDir, { recursive: true, mode: 0o700 });
  try { await readFile(readyPath); return indexDir; } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const files = await readdir(reportsDir);
  for (const name of files.filter(safeReportName)) {
    const old = JSON.parse(await readFile(join(reportsDir, name), 'utf8'));
    if (!old?.article?.url || !old?.id) throw new Error('REPORT_INDEX_MIGRATION_FAILED');
    const path = join(indexDir, `${urlKey(old.article.url)}.json`);
    try { await writeExclusive(path, `${JSON.stringify({ id: old.id })}\n`); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if ((await readIndex(path)).id !== old.id) throw new Error('DUPLICATE_URL_IN_HISTORY');
    }
  }
  await writeOrReuse(readyPath, 'v1\n');
  return indexDir;
}

export async function saveCodexReport({ input, settings, baseDir = resolve('.app-data') }) {
  const purchasedArticles = await loadPurchasedArticles(baseDir);
  const report = validateAndBuildReport(input, settings, purchasedArticles);
  const reportsDir = join(baseDir, 'reports'), notesDir = join(baseDir, 'writing-notes'), evaluationsDir = join(baseDir, 'evaluation-reports');
  await mkdir(reportsDir, { recursive: true, mode: 0o700 });
  await mkdir(notesDir, { recursive: true, mode: 0o700 }); await mkdir(evaluationsDir, { recursive: true, mode: 0o700 });
  const indexDir = await ensureUrlIndex(baseDir, reportsDir);
  const json = `${JSON.stringify(report, null, 2)}\n`, hash = digest(json);
  const reportPath = join(reportsDir, `${report.id}.json`), notePath = join(notesDir, `${report.id}.md`),
    evaluationPath = join(evaluationsDir, `${report.id}.md`);
  const indexPath = join(indexDir, `${urlKey(report.article.url)}.json`);
  try { await writeExclusive(indexPath, `${JSON.stringify({ id: report.id })}\n`); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if ((await readIndex(indexPath)).id !== report.id) throw new Error('DUPLICATE_URL');
  }
  try {
    const existing = await readFile(reportPath, 'utf8');
    if (digest(existing) !== hash) throw new Error('REPORT_ID_CONFLICT');
    await repairMissing(notePath, `${report.writingReferenceMarkdown.trim()}\n`);
    await repairMissing(evaluationPath, renderEvaluationMarkdown(report));
    return { status: 'reused', reportPath, notePath, evaluationPath, sha256: hash, report };
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const noteContent = `${report.writingReferenceMarkdown.trim()}\n`;
  await writeOrReuse(notePath, noteContent);
  await writeOrReuse(evaluationPath, renderEvaluationMarkdown(report));
  try { await writeExclusive(reportPath, json); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const existing = await readFile(reportPath, 'utf8');
    if (digest(existing) !== hash) throw new Error('REPORT_ID_CONFLICT');
    return { status: 'reused', reportPath, notePath, evaluationPath, sha256: hash, report };
  }
  return { status: 'saved', reportPath, notePath, evaluationPath, sha256: hash, report };
}

// 部分評価を、同じID・URLの確認済み完成版へ移す専用経路。
// 旧版ハッシュで競合を検出し、三ファイルの旧版を退避してからJSONを最後に確定する。
export async function completeCodexReport({ input, settings, expectedSha256, baseDir = resolve('.app-data') }) {
  if (!/^[a-f0-9]{64}$/.test(expectedSha256 ?? '')) throw new Error('EXPECTED_SHA256_REQUIRED');
  const report = validateAndBuildReport(input, settings, await loadPurchasedArticles(baseDir));
  if (!evaluationCompletion(report).complete) throw new Error('REVISION_MUST_COMPLETE_PUBLIC_READING');
  const reportPath = join(baseDir, 'reports', `${report.id}.json`);
  const notePath = join(baseDir, 'writing-notes', `${report.id}.md`);
  const evaluationPath = join(baseDir, 'evaluation-reports', `${report.id}.md`);
  const locksDir = join(baseDir, 'report-revision-locks');
  await mkdir(locksDir, { recursive: true, mode: 0o700 });
  const lockPath = join(locksDir, `${report.id}.lock`);
  let lock;
  try { lock = await open(lockPath, 'wx', 0o600); }
  catch (error) { if (error.code === 'EEXIST') throw new Error('REPORT_REVISION_IN_PROGRESS'); throw error; }
  let keepLock = false, revisionPath;
  try {
    await lock.writeFile(`${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`);
    const oldJSON = await optionalRead(reportPath);
    if (oldJSON === null) throw new Error('REPORT_TO_REVISE_NOT_FOUND');
    if (digest(oldJSON) !== expectedSha256) throw new Error('REPORT_REVISION_STALE');
    const old = JSON.parse(oldJSON);
    if (old.id !== report.id || old.article?.site !== report.article.site || old.article?.url !== report.article.url)
      throw new Error('REPORT_REVISION_ARTICLE_MISMATCH');
    if (evaluationCompletion(old).complete) throw new Error('REPORT_ALREADY_COMPLETE');
    if (Date.parse(report.evaluatedAt) < Date.parse(old.evaluatedAt)) throw new Error('REPORT_REVISION_TIME_REGRESSION');
    const index = await readIndex(join(baseDir, 'url-index', `${urlKey(report.article.url)}.json`));
    if (index.id !== report.id) throw new Error('DUPLICATE_URL');
    const [oldNote, oldEvaluation] = await Promise.all([optionalRead(notePath), optionalRead(evaluationPath)]);
    if (oldNote !== null && oldNote !== `${old.writingReferenceMarkdown.trim()}\n`
      || oldEvaluation !== null && oldEvaluation !== renderEvaluationMarkdown(old)) throw new Error('REPORT_ARTIFACT_EDITED');
    const json = `${JSON.stringify(report, null, 2)}\n`;
    const hash = digest(json);
    revisionPath = join(baseDir, 'report-revisions', report.id, randomUUID());
    await mkdir(revisionPath, { recursive: true, mode: 0o700 });
    const files = [[reportPath, 'report.json', oldJSON, json],
      [evaluationPath, 'evaluation.md', oldEvaluation, renderEvaluationMarkdown(report)],
      [notePath, 'writing-note.md', oldNote, `${report.writingReferenceMarkdown.trim()}\n`]];
    for (const [, name, oldContent, content] of files) {
      if (oldContent !== null) await writeExclusive(join(revisionPath, name), oldContent);
      await writeExclusive(join(revisionPath, `next-${name}`), content);
    }
    const metaPath = join(revisionPath, 'revision.json');
    const metadata = { reportId: report.id, expectedSha256, sha256: hash, revisedAt: new Date().toISOString(),
      missingPreviousArtifacts: files.filter(([, , content]) => content === null).map(([, name]) => name) };
    await writeExclusive(metaPath, `${JSON.stringify({ ...metadata, status: 'prepared' }, null, 2)}\n`);
    try {
      // 読取り側はlockが残っている間、評価成功・同期対象にしない。
      for (const [path, , , content] of [files[2], files[1], files[0]]) await replaceAtomically(path, content);
      await replaceAtomically(metaPath, `${JSON.stringify({ ...metadata, status: 'completed' }, null, 2)}\n`);
    } catch (error) {
      try {
        for (const [path, , content] of files) {
          if (content === null) await unlink(path).catch(failure => { if (failure.code !== 'ENOENT') throw failure; });
          else await replaceAtomically(path, content);
        }
        await replaceAtomically(metaPath, `${JSON.stringify({ ...metadata, status: 'rolled_back' }, null, 2)}\n`);
      } catch {
        keepLock = true;
        throw new Error('REPORT_REVISION_RECOVERY_REQUIRED');
      }
      throw error;
    }
    return { status: 'completed', reportPath, notePath, evaluationPath, revisionPath, sha256: hash, report };
  } finally {
    await lock.close();
    if (!keepLock) await unlink(lockPath);
  }
}

export async function loadReportStates(reports, baseDir = resolve('.app-data')) {
  return new Map(await Promise.all(reports.map(async report => {
    const nonempty = async path => {
      try { const info = await stat(path); return info.isFile() && info.size > 0; }
      catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    };
    const [note, evaluation, revisionInProgress] = await Promise.all([
      nonempty(join(baseDir, 'writing-notes', `${report.id}.md`)),
      nonempty(join(baseDir, 'evaluation-reports', `${report.id}.md`)),
      stat(join(baseDir, 'report-revision-locks', `${report.id}.lock`)).then(() => true,
        error => { if (error.code === 'ENOENT') return false; throw error; }),
    ]);
    return [report.id, { report, artifactsComplete: note && evaluation, revisionInProgress }];
  })));
}

export async function listReports(baseDir = resolve('.app-data')) {
  let files; try { files = await readdir(join(baseDir, 'reports')); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const reports = [];
  for (const name of files.filter(safeReportName).slice(0, 10_000)) {
    try { reports.push(JSON.parse(await readFile(join(baseDir, 'reports', name), 'utf8'))); } catch { /* hide corrupt/incomplete files */ }
  }
  return reports.sort((a, b) => b.evaluatedAt.localeCompare(a.evaluatedAt));
}

export async function readReport(id, baseDir = resolve('.app-data')) {
  if (!/^[a-z0-9][a-z0-9_-]{0,79}$/.test(id)) return null;
  try { return JSON.parse(await readFile(join(baseDir, 'reports', `${id}.json`), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function readWritingNote(id, baseDir = resolve('.app-data')) {
  if (!/^[a-z0-9][a-z0-9_-]{0,79}$/.test(id)) return null;
  try { return await readFile(join(baseDir, 'writing-notes', `${id}.md`), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function readEvaluationMarkdown(id, baseDir = resolve('.app-data')) {
  if (!/^[a-z0-9][a-z0-9_-]{0,79}$/.test(id)) return null;
  try { return await readFile(join(baseDir, 'evaluation-reports', `${id}.md`), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function backfillEvaluationMarkdowns(baseDir = resolve('.app-data')) {
  const reportsDir = join(baseDir, 'reports'), evaluationsDir = join(baseDir, 'evaluation-reports');
  let names; try { names = await readdir(reportsDir); } catch (error) { if (error.code === 'ENOENT') return { saved: 0, existing: 0 }; throw error; }
  await mkdir(evaluationsDir, { recursive: true, mode: 0o700 });
  const result = { saved: 0, existing: 0 };
  for (const name of names.filter(safeReportName)) {
    const report = JSON.parse(await readFile(join(reportsDir, name), 'utf8'));
    if (report.id !== name.slice(0, -5) || !report.article?.title || !report.scores || !report.decision) throw new Error('INVALID_SAVED_REPORT');
    const path = join(evaluationsDir, `${report.id}.md`);
    try { await writeExclusive(path, renderEvaluationMarkdown(report)); result.saved++; }
    catch (error) { if (error.code === 'EEXIST') result.existing++; else throw error; }
  }
  return result;
}
