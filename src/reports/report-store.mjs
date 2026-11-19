import { mkdir, open, readFile, readdir, link, unlink, rename, stat } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { validateAndBuildReport } from './codex-report.mjs';
import { axisLabels, groupLabels } from '../evaluation/axis-labels.mjs';
import { loadPurchasedArticles } from '../purchases/owned-articles.mjs';
import { evaluationCompletion } from './completion.mjs';
import { assertPipelineLease } from '../operations/lease-guard.mjs';
import { acquireFileLock } from '../operations/file-lock.mjs';
import { mapWithConcurrency } from '../operations/map-with-concurrency.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const safeReportName = name => /^[a-z0-9][a-z0-9_-]{0,79}\.json$/.test(name);
async function reconcileRevision(id, baseDir, check = assertPipelineLease) {
  const root = join(baseDir, 'report-revisions', id);
  const names = await readdir(root).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const revisions = [];
  for (const name of names.filter(n => /^[a-f0-9-]{36}$/.test(n))) {
    const text = await optionalRead(join(root, name, 'revision.json'));
    if (text) revisions.push({ meta: JSON.parse(text), dir: join(root, name) });
  }
  revisions.sort((a, b) => String(b.meta.revisedAt).localeCompare(String(a.meta.revisedAt)));
  const revision = revisions[0];
  if (!revision || revision.meta.status !== 'prepared') return;
  const { meta, dir } = revision;
  const currentJSON = await optionalRead(join(baseDir, 'reports', `${id}.json`));
  const nextJSON = await optionalRead(join(dir, 'next-report.json'));
  if (meta.reportId !== id || !currentJSON || !nextJSON || digest(nextJSON) !== meta.sha256
    || ![meta.expectedSha256, meta.sha256].includes(digest(currentJSON))) throw new Error('REPORT_REVISION_RECOVERY_REQUIRED');
  const commit = digest(currentJSON) === meta.sha256;
  const nextReport = JSON.parse(nextJSON);
  if (nextReport.id !== id) throw new Error('REPORT_REVISION_RECOVERY_REQUIRED');
  const targets = [['writing-notes', 'writing-note.md'], ['evaluation-reports', 'evaluation.md'], ['reports', 'report.json']];
  const files = [];
  for (const [folder, name] of targets) {
    const path = join(baseDir, folder, `${id}.${folder === 'reports' ? 'json' : 'md'}`);
    const oldText = await optionalRead(join(dir, name)), nextText = await optionalRead(join(dir, `next-${name}`));
    const current = await optionalRead(path);
    if (nextText === null || current !== oldText && current !== nextText) throw new Error('REPORT_REVISION_RECOVERY_REQUIRED');
    if (folder === 'reports' && (oldText === null || digest(oldText) !== meta.expectedSha256)
      || folder === 'evaluation-reports' && nextText !== renderEvaluationMarkdown(nextReport)
      || folder === 'writing-notes' && nextText !== `${nextReport.writingReferenceMarkdown.trim()}\n`)
      throw new Error('REPORT_REVISION_RECOVERY_REQUIRED');
    files.push({ path, text: commit ? nextText : oldText });
  }
  for (const file of files) {
    await check();
    if (file.text === null) await unlink(file.path).catch(error => { if (error.code !== 'ENOENT') throw error; });
    else await replaceAtomically(file.path, file.text);
  }
  await check();
  await replaceAtomically(join(dir, 'revision.json'), `${JSON.stringify({ ...meta, status: commit ? 'completed' : 'rolled_back', recoveredAt: new Date().toISOString() }, null, 2)}\n`);
}
export async function recoverReportRevisions(baseDir = resolve('.app-data'), { check = assertPipelineLease } = {}) {
  const root = join(baseDir, 'report-revision-locks');
  const names = await readdir(root).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const results = [];
  for (const name of names.filter(n => /^[a-z0-9][a-z0-9_-]{0,79}\.lock$/.test(n))) {
    await check();
    const path = join(root, name), id = name.slice(0, -5);
    let lock;
    try { lock = await acquireFileLock(path, 'REPORT_REVISION_IN_PROGRESS', { mutexDir: join(baseDir, 'operations') }); }
    catch (error) { if (error.message === 'REPORT_REVISION_IN_PROGRESS') continue; throw error; }
    let preserve = false;
    try { await reconcileRevision(id, baseDir, check); results.push({ id, status: 'recovered' }); }
    catch { preserve = true; results.push({ id, status: 'recovery_required' }); }
    finally { await lock.close({ preserve }); }
  }
  return results;
}
const escapeMarkdown = value => String(value).replace(/[\\`*_[\]{}()#+!|]/g, '\\$&');
const decisionLabel = Object.freeze({ buy: '購入推奨', hold: '保留', skip: '見送り' });
export function renderEvaluationMarkdown(report) {
  const score = key => report.scores[key].score === null ? '未評価' : report.scores[key].score.toFixed(1);
  const price = report.source.priceJPY === null ? '未確認' : `${report.source.priceJPY.toLocaleString('ja-JP')}円`;
  const hasTrustAxes = Boolean(report.axes.T);
  const groups = hasTrustAxes ? ['Q', 'F', 'M', 'T'] : ['Q', 'F', 'M'];
  const axisDetails = groups.map(group => `### ${group} ${groupLabels[group]}（${score(group)}点）\n\n${Object.entries(report.axes[group]).map(([id, item]) => `#### ${id} ${axisLabels[id]}：${item.score === null ? '未評価' : `${item.score}/4点`}\n\n${escapeMarkdown(item.reason.trim())}`).join('\n\n')}`).join('\n\n');
  const warningNames = { UNQUALIFIED_DIVINATION_OR_TREATMENT: '資格・実績のない占い鑑定販売・施術の推奨',
    FAKE_FOLLOWER_OR_SOCKPUPPET: 'サクラ・フォロワー購入の推奨', FABRICATED_LIVED_EXPERIENCE: '実体験を偽るキャラ設計',
    COPYRIGHT_INFRINGEMENT_GUIDANCE: '著作権侵害の指南' };
  const warningText = report.warnings === undefined ? '未評価（旧評価のため警告は未判定）'
    : report.warnings.length ? report.warnings.map(item => `- ${warningNames[item.code] ?? item.code}：${escapeMarkdown(item.evidence)}`).join('\n') : '該当なし';
  const trustHeader = hasTrustAxes
    ? `- T 信頼性：${report.scores.T ? `${score('T')}点` : '未評価'}\n- 補足警告：${report.warnings === undefined ? '未評価' : report.warnings.length ? report.warnings.map(item => warningNames[item.code] ?? item.code).join('、') : '該当なし'}\n`
    : '';
  const coverageLine = `各項目は0〜4点。未評価は0点として扱わず、${hasTrustAxes ? '各グループ' : 'Q・F・M'}の集計から除外します。以下の文章は確認できた無料部分と登録済みのプロジェクト情報に基づきます。`;
  const warningSection = hasTrustAxes ? `\n## 点数とは別の補足警告\n\n${warningText}\n` : '';
  return `# 記事評価：${escapeMarkdown(report.article.title)}

- 評価対象：公開無料部分のみ。有料部分は未読
- 元記事URL：${report.article.url}
- 評価日時：${report.evaluatedAt}
- Q 記事品質：${score('Q')}点
- F プロジェクト適合：${score('F')}点
- M 販売設計：${score('M')}点
${trustHeader}- 購入判断：${decisionLabel[report.decision.recommendation] ?? '判定対象外'}
- 判定理由コード：${report.decision.reasons.join('、')}
- 評価時の価格：${price}（現在の価格は元記事で再確認）

## 要約

${escapeMarkdown(report.summary)}

## 項目別の採点と評価

${coverageLine}

${axisDetails}
${warningSection}
${report.reportMarkdown.trim()}
`;
}
function urlKey(value) {
  const url = new URL(value);
  return digest(`${url.hostname}${url.pathname.replace(/\/+$/, '') || '/'}`);
}
async function writeExclusive(path, content) {
  await assertPipelineLease();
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
  await assertPipelineLease();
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

// Restore missing artifacts from the exact saved JSON, without recalculating it
// under newer settings. Share the revision lock with completeCodexReport.
export async function repairCodexReport({ id, expectedSha256, baseDir = resolve('.app-data') }) {
  if (!/^[a-z0-9][a-z0-9_-]{0,79}$/.test(id ?? '')) throw new Error('INVALID_REPORT_ID');
  if (!/^[a-f0-9]{64}$/.test(expectedSha256 ?? '')) throw new Error('EXPECTED_SHA256_REQUIRED');
  const locksDir = join(baseDir, 'report-revision-locks');
  await mkdir(locksDir, { recursive: true, mode: 0o700 });
  const lockPath = join(locksDir, `${id}.lock`);
  const lock = await acquireFileLock(lockPath, 'REPORT_REVISION_IN_PROGRESS', { mutexDir: join(baseDir, 'operations') });
  let preserve = false;
  try {
    try { await reconcileRevision(id, baseDir); } catch (error) { preserve = true; throw error; }
    const reportPath = join(baseDir, 'reports', `${id}.json`);
    const oldJSON = await optionalRead(reportPath);
    if (oldJSON === null) throw new Error('REPORT_TO_REVISE_NOT_FOUND');
    if (digest(oldJSON) !== expectedSha256) throw new Error('REPORT_REVISION_STALE');
    const report = JSON.parse(oldJSON);
    if (report.id !== id || !evaluationCompletion(report).complete) throw new Error('REPAIR_REQUIRES_COMPLETE_REPORT');
    const notePath = join(baseDir, 'writing-notes', `${id}.md`);
    const evaluationPath = join(baseDir, 'evaluation-reports', `${id}.md`);
    await mkdir(join(baseDir, 'writing-notes'), { recursive: true, mode: 0o700 });
    await mkdir(join(baseDir, 'evaluation-reports'), { recursive: true, mode: 0o700 });
    for (const [path, content] of [[notePath, `${report.writingReferenceMarkdown.trim()}\n`],
      [evaluationPath, renderEvaluationMarkdown(report)]]) {
      const previous = await optionalRead(path);
      if (previous === null) await writeOrReuse(path, content);
      else if (previous === '') await replaceAtomically(path, content);
    }
    return { status: 'repaired', reportPath, notePath, evaluationPath, sha256: expectedSha256, report };
  } finally { await lock.close({ preserve }); }
}

// 部分評価を、同じID・URLの確認済み完成版へ移す専用経路。
// 旧版ハッシュで競合を検出し、三ファイルの旧版を退避してからJSONを最後に確定する。
export async function completeCodexReport({ input, settings, expectedSha256, baseDir = resolve('.app-data'), allowComplete = false }) {
  if (!/^[a-f0-9]{64}$/.test(expectedSha256 ?? '')) throw new Error('EXPECTED_SHA256_REQUIRED');
  const report = validateAndBuildReport(input, settings, await loadPurchasedArticles(baseDir));
  if (!evaluationCompletion(report).complete) throw new Error('REVISION_MUST_COMPLETE_PUBLIC_READING');
  const reportPath = join(baseDir, 'reports', `${report.id}.json`);
  const notePath = join(baseDir, 'writing-notes', `${report.id}.md`);
  const evaluationPath = join(baseDir, 'evaluation-reports', `${report.id}.md`);
  const locksDir = join(baseDir, 'report-revision-locks');
  await mkdir(locksDir, { recursive: true, mode: 0o700 });
  const lockPath = join(locksDir, `${report.id}.lock`);
  const lock = await acquireFileLock(lockPath, 'REPORT_REVISION_IN_PROGRESS', { mutexDir: join(baseDir, 'operations') });
  let keepLock = false, revisionPath;
  try {
    try { await reconcileRevision(report.id, baseDir); } catch (error) { keepLock = true; throw error; }
    const oldJSON = await optionalRead(reportPath);
    if (oldJSON === null) throw new Error('REPORT_TO_REVISE_NOT_FOUND');
    if (digest(oldJSON) !== expectedSha256) throw new Error('REPORT_REVISION_STALE');
    const old = JSON.parse(oldJSON);
    if (old.id !== report.id || old.article?.site !== report.article.site || old.article?.url !== report.article.url)
      throw new Error('REPORT_REVISION_ARTICLE_MISMATCH');
    if (evaluationCompletion(old).complete && !allowComplete) throw new Error('REPORT_ALREADY_COMPLETE');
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
    await lock.close({ preserve: keepLock });
  }
}

export async function loadReportStates(reports, baseDir = resolve('.app-data')) {
  const nonempty = async path => {
    try { const info = await stat(path); return info.isFile() && info.size > 0; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  };
  const states = await mapWithConcurrency(reports, 12, async report => {
    const note = await nonempty(join(baseDir, 'writing-notes', `${report.id}.md`));
    const evaluation = await nonempty(join(baseDir, 'evaluation-reports', `${report.id}.md`));
    let revisionInProgress = false;
    try { await stat(join(baseDir, 'report-revision-locks', `${report.id}.lock`)); revisionInProgress = true; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    return [report.id, { report, artifactsComplete: note && evaluation, revisionInProgress }];
  });
  return new Map(states);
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
