import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, readdir, mkdir, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateAndBuildReport } from '../src/reports/codex-report.mjs';
import { backfillEvaluationMarkdowns, completeCodexReport, listReports, loadReportStates, saveCodexReport } from '../src/reports/report-store.mjs';
import { evaluationCompletion } from '../src/reports/completion.mjs';
import { handleRequest } from '../src/app/server.mjs';
import { matchPurchasedArticle, withCurrentPurchaseStatus } from '../src/purchases/owned-articles.mjs';

const settings = { version: 1, preferredArticlePriceJPY: 2000, maxArticlePriceJPY: 3000, comparisonSettingsComplete: false };
const axis = score => ({ score, reason: '根拠：公開無料部分には、対象読者が最初の投稿を作るための手順と例が具体的に書かれている。\n採点理由：投稿前の段階にも使える説明で、評価軸の基準では十分に具体的な水準に相当する。\n不足・留保：成果が出るまでの条件と、異なるテーマで使った場合の例外は無料部分では確認できない。' });
const reportSections = ['良かった点', '悪かった点・不足', '公平な反論', 'あなたに使える理由', '今は使いにくい理由',
  '改善するなら', 'マーケティング目線で不足するもの', '筆者の思惑の仮説', '補足診断', '有料部分の未確認事項'];
const noteSections = ['参考になる構成', 'そのまま真似しない点', '自分の記事への応用例', '公開前チェック'];
const reportMarkdown = `# 詳細評価\n\n${reportSections.map(name => `## ${name}\n\n${'無料部分で確認したことと未確認の条件を分け、具体例を添えて記載する。'.repeat(2)}`).join('\n\n')}`;
const writingReferenceMarkdown = `# 執筆参考\n\n${noteSections.map(name => `## ${name}\n\n${'自分の記事に応用する際の条件と構成例を記載する。実践後の確認方法も自分で検証する。'.repeat(3)}`).join('\n\n')}`;
const fixture = (overrides = {}) => ({
  formatVersion: 'codex-report-3', id: 'note-sample-20260919',
  article: { site: 'note', title: '架空の表示確認記事', url: 'https://note.com/example/n/example', author: '例示' },
  evaluatedAt: '2026-09-19T12:00:00.000Z',
  source: { scopeStatus: 'verified_public', offerType: 'single_article', priceJPY: 980, currency: 'JPY', priceObservedAt: '2026-09-19T11:59:00.000Z', unreadImageCount: 0, mediaImpact: 'none' },
  axes: { Q: Object.fromEntries(['Q1','Q2','Q3','Q4','Q5'].map(id => [id, axis(3)])),
    F: Object.fromEntries(['F1','F2','F3','F4','F5'].map(id => [id, axis(3)])),
    M: Object.fromEntries(['M1','M2','M3','M4','M5','M6'].map(id => [id, axis(3)])) },
  paidOfferChecks: { PO1: true, PO2: true }, summary: '表示と保存を検証するための架空要約。',
  reportMarkdown, writingReferenceMarkdown,
  evaluationOrigin: 'codex', purchasedContentRead: false, ...overrides,
});
const modernFixture = (overrides = {}) => fixture({ formatVersion: 'codex-report-4',
  axes: { ...fixture().axes, T: Object.fromEntries(['T1','T2','T3','T4'].map(id => [id, axis(3)])) }, warnings: [], ...overrides });

const sha256 = value => createHash('sha256').update(value).digest('hex');
const partialFixture = () => fixture({ source: { ...fixture().source, scopeStatus: 'partial', unreadImageCount: 2, mediaImpact: 'unknown' } });

test('完了判定は保存件数・購入hold・比較設定のnullと切り離す', () => {
  const full = validateAndBuildReport(fixture(), settings);
  assert.equal(full.decision.recommendation, 'hold');
  assert.equal(evaluationCompletion(full).complete, true);
  assert.equal(evaluationCompletion(full, { artifactsComplete: false }).complete, false);
  assert.equal(evaluationCompletion(full, { revisionInProgress: true }).complete, false);
  assert.equal(evaluationCompletion(validateAndBuildReport(partialFixture(), settings)).complete, false);
  assert.equal(evaluationCompletion({ source: { scopeStatus: 'verified_public', unreadImageCount: null } }).complete, false);
});

test('部分評価の三ファイルを退避し、同じID・URLの完成版として安全に更新する', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'report-complete-'));
  const saved = await saveCodexReport({ input: partialFixture(), settings, baseDir });
  const oldJSON = await readFile(saved.reportPath, 'utf8');
  const oldNote = await readFile(saved.notePath, 'utf8');
  const oldEvaluation = await readFile(saved.evaluationPath, 'utf8');
  const completed = await completeCodexReport({ input: fixture({ summary: '公開画像を確認して完成させた評価。' }), settings, baseDir,
    expectedSha256: sha256(oldJSON) });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.report.id, saved.report.id);
  assert.equal(evaluationCompletion(completed.report).complete, true);
  assert.equal(await readFile(join(completed.revisionPath, 'report.json'), 'utf8'), oldJSON);
  assert.equal(await readFile(join(completed.revisionPath, 'writing-note.md'), 'utf8'), oldNote);
  assert.equal(await readFile(join(completed.revisionPath, 'evaluation.md'), 'utf8'), oldEvaluation);
  assert.equal(JSON.parse(await readFile(join(completed.revisionPath, 'revision.json'), 'utf8')).status, 'completed');
  assert.equal((await listReports(baseDir)).length, 1);
  assert.equal((await loadReportStates(await listReports(baseDir), baseDir)).get(saved.report.id).artifactsComplete, true);
  assert.equal((await readdir(join(baseDir, 'report-revision-locks'))).length, 0);
  assert.match(await readFile(saved.evaluationPath, 'utf8'), /公開画像を確認して完成させた評価/);
});

test('完成版への更新は旧版ハッシュ・同一URL・日時・未完了状態を確認し、部分版の上書きを拒否', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'report-revision-guards-'));
  const saved = await saveCodexReport({ input: partialFixture(), settings, baseDir });
  const args = { settings, baseDir, expectedSha256: saved.sha256 };
  await assert.rejects(completeCodexReport({ ...args, input: fixture(), expectedSha256: '0'.repeat(64) }), /REPORT_REVISION_STALE/);
  await assert.rejects(completeCodexReport({ ...args, input: fixture(), expectedSha256: undefined }), /EXPECTED_SHA256_REQUIRED/);
  await assert.rejects(completeCodexReport({ ...args, input: partialFixture() }), /REVISION_MUST_COMPLETE_PUBLIC_READING/);
  await assert.rejects(completeCodexReport({ ...args, input: fixture({ article: { ...fixture().article, url: 'https://note.com/example/n/other' } }) }), /REPORT_REVISION_ARTICLE_MISMATCH/);
  await assert.rejects(completeCodexReport({ ...args, input: fixture({ evaluatedAt: '2026-09-19T11:59:30.000Z' }) }), /REPORT_REVISION_TIME_REGRESSION/);
  assert.equal(sha256(await readFile(saved.reportPath, 'utf8')), saved.sha256);
  const completed = await completeCodexReport({ ...args, input: fixture() });
  await assert.rejects(completeCodexReport({ ...args, expectedSha256: completed.sha256, input: fixture({ summary: '別の採点変更。' }) }), /REPORT_ALREADY_COMPLETE/);
});

test('明示した再評価だけは完成済み報告を更新し、旧版をrevisionへ保存する', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'report-reevaluate-complete-'));
  const saved = await saveCodexReport({ input: fixture(), settings, baseDir });
  const oldText = await readFile(saved.reportPath, 'utf8'), expectedSha256 = sha256(oldText);
  const revisedInput = fixture({ summary: '登録済みの学習課題と既知知識を比較する再評価の結果。' });
  await assert.rejects(completeCodexReport({ input: revisedInput, settings, expectedSha256, baseDir }), /REPORT_ALREADY_COMPLETE/);
  const revised = await completeCodexReport({ input: revisedInput, settings, expectedSha256, baseDir, allowComplete: true });
  assert.equal(revised.status, 'completed');
  assert.equal(revised.report.summary, revisedInput.summary);
  assert.equal(await readFile(join(revised.revisionPath, 'report.json'), 'utf8'), oldText);
  assert.equal(JSON.parse(await readFile(join(revised.revisionPath, 'revision.json'), 'utf8')).status, 'completed');
  assert.equal((await listReports(baseDir))[0].summary, revisedInput.summary);
});

test('完成版更新でも本人の追記を上書きせず、入力は再試行用に保持できる', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'report-revision-edited-'));
  const saved = await saveCodexReport({ input: partialFixture(), settings, baseDir });
  await writeFile(saved.notePath, '本人が追記した内容', 'utf8');
  await assert.rejects(completeCodexReport({ input: fixture(), settings, baseDir, expectedSha256: saved.sha256 }), /REPORT_ARTIFACT_EDITED/);
  assert.equal(await readFile(saved.notePath, 'utf8'), '本人が追記した内容');
  assert.equal(sha256(await readFile(saved.reportPath, 'utf8')), saved.sha256);
});

test('二重の完成版更新では一方だけを確定し、更新ロックが残れば完了にしない', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'report-revision-race-'));
  const saved = await saveCodexReport({ input: partialFixture(), settings, baseDir });
  const args = { input: fixture(), settings, baseDir, expectedSha256: saved.sha256 };
  const results = await Promise.allSettled([completeCodexReport(args), completeCodexReport(args)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.match(results.find(result => result.status === 'rejected').reason.message, /REPORT_REVISION_IN_PROGRESS|REPORT_REVISION_STALE/);
  const lockPath = join(baseDir, 'report-revision-locks', `${saved.report.id}.lock`);
  await writeFile(lockPath, '', 'utf8');
  const states = await loadReportStates(await listReports(baseDir), baseDir);
  assert.equal(evaluationCompletion(states.get(saved.report.id).report, states.get(saved.report.id)).complete, false);
});

test('保存済み評価に不足するファイルだけを再生成し、完了判定へ戻す', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'report-repair-'));
  const saved = await saveCodexReport({ input: fixture(), settings, baseDir });
  await unlink(saved.notePath);
  let states = await loadReportStates(await listReports(baseDir), baseDir);
  assert.equal(states.get(saved.report.id).artifactsComplete, false);
  await saveCodexReport({ input: fixture(), settings, baseDir });
  states = await loadReportStates(await listReports(baseDir), baseDir);
  assert.equal(evaluationCompletion(states.get(saved.report.id).report, states.get(saved.report.id)).complete, true);
});

test('点数と購入判断は保存側で計算し、設定不足なら保留にする', () => {
  const report = validateAndBuildReport(fixture(), settings);
  assert.equal(report.scores.Q.score, 75); assert.equal(report.scores.F.score, 75);
  assert.equal(report.decision.recommendation, 'hold');
  assert.ok(report.decision.reasons.includes('PROJECT_COMPARISON_INCOMPLETE'));
});

test('購入済みURLは他の条件より先に見送り、省略題名と作者の一致は確認待ちにする', () => {
  const sameUrl = [{ id: 'owned-url', site: 'note', titleVisible: '別の表示名', titleComplete: true,
    authorVisible: '例示', articleUrl: 'https://note.com/example/n/example' }];
  const owned = validateAndBuildReport(fixture(), settings, sameUrl);
  assert.deepEqual(owned.decision, { recommendation: 'skip', certainty: 'high', reasons: ['ALREADY_OWNED'] });
  const visible = '架空の表示確認記事について詳しく解説する...';
  const possible = [{ id: 'owned-title', site: 'note', titleVisible: visible, titleComplete: false,
    authorVisible: '例示', articleUrl: null }];
  const input = fixture({ article: { ...fixture().article, title: '架空の表示確認記事について詳しく解説する完全版',
    author: '例示｜投稿教材' } });
  const matched = matchPurchasedArticle(input.article, possible);
  assert.equal(matched.status, 'possible');
  assert.equal(matchPurchasedArticle(input.article, [{ ...possible[0], titleVisible: input.article.title,
    titleComplete: true }]).status, 'possible');
  assert.deepEqual(validateAndBuildReport(input, settings, possible).decision,
    { recommendation: 'hold', certainty: 'low', reasons: ['POSSIBLY_ALREADY_OWNED'] });
  assert.equal(matchPurchasedArticle({ ...input.article, author: '別人' }, possible), null);
  assert.equal(withCurrentPurchaseStatus(owned, sameUrl).currentPurchaseStatus.status, 'owned');
});

test('保存側は非公開の購入済み一覧を読み、既知URLの買い直しを勧めない', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'report-purchased-'));
  await writeFile(join(baseDir, 'purchased-articles.json'), JSON.stringify({ version: 1, articles: [{
    id: 'owned-note', site: 'note', titleVisible: '架空の表示確認記事', titleComplete: true,
    authorVisible: '例示', articleUrl: 'https://note.com/example/n/example',
  }] }), 'utf8');
  const result = await saveCodexReport({ input: fixture(), settings, baseDir });
  assert.equal(result.report.decision.recommendation, 'skip');
  assert.deepEqual(result.report.decision.reasons, ['ALREADY_OWNED']);
});

test('本文・HTML等の余分な入力と、別ホストのURLを拒否する', () => {
  assert.throws(() => validateAndBuildReport({ ...fixture(), sourceText: '保存禁止の本文' }, settings), /INVALID_REPORT/);
  assert.throws(() => validateAndBuildReport(fixture({ article: { ...fixture().article, url: 'https://evil.example/' } }), settings), /INVALID_ARTICLE/);
  const normalized = validateAndBuildReport(fixture({ article: { ...fixture().article,
    url: 'https://note.com/example/n/example?tracking=hidden#section' } }), settings);
  assert.equal(normalized.article.url, 'https://note.com/example/n/example');
});

test('無料範囲や画像の確認が足りなければ低い点数でも保留にする', () => {
  const Q = Object.fromEntries(['Q1','Q2','Q3','Q4','Q5'].map(id => [id, axis(0)]));
  const report = validateAndBuildReport(fixture({ axes: { ...fixture().axes, Q },
    source: { ...fixture().source, scopeStatus: 'partial' } }), { ...settings, comparisonSettingsComplete: true });
  assert.equal(report.decision.recommendation, 'hold');
  assert.ok(report.decision.reasons.includes('SOURCE_SCOPE_INCOMPLETE'));
});

test('月額や無料商品、評価本文に書かれた独自の購入判定を拒否する', () => {
  assert.throws(() => validateAndBuildReport(fixture({ source: { ...fixture().source, offerType: 'subscription' } }), settings), /INVALID_SOURCE/);
  assert.throws(() => validateAndBuildReport(fixture({ source: { ...fixture().source, priceJPY: 0 } }), settings), /INVALID_SOURCE/);
  assert.throws(() => validateAndBuildReport(fixture({ reportMarkdown: `${reportMarkdown}\n\n判定：購入推奨` }), settings), /INVALID_CONTENT/);
});

test('価格確認が評価時刻より後の入力を拒否する', () => {
  const source = { ...fixture().source, priceObservedAt: '2026-09-19T12:00:00.001Z' };
  assert.throws(() => validateAndBuildReport(fixture({ source }), settings), /INVALID_SOURCE/);
});

test('旧評価はT未適用で従来の判定を保ち、新評価はTを独立集計する', () => {
  const old = validateAndBuildReport(fixture(), { ...settings, comparisonSettingsComplete: true });
  assert.equal(old.formatVersion, 'codex-report-3');
  assert.equal(old.scores.T, undefined);
  assert.equal(old.decision.recommendation, 'buy');
  const base = modernFixture();
  const current = validateAndBuildReport(modernFixture({ axes: { ...base.axes,
    T: { T1: axis(4), T2: axis(2), T3: axis(3), T4: axis(null) } } }),
  { ...settings, comparisonSettingsComplete: true });
  assert.equal(current.scores.T.coverage, 0.8);
  assert.equal(current.scores.T.score, 75);
  assert.equal(current.decision.recommendation, 'buy');
});

test('Tの評価可能割合不足・低得点・T3最低点未達は保留にする', () => {
  const assess = axes => validateAndBuildReport(modernFixture({ axes: { ...modernFixture().axes, T: axes } }),
    { ...settings, comparisonSettingsComplete: true });
  const lowCoverage = assess({ T1: axis(null), T2: axis(3), T3: axis(3), T4: axis(3) });
  assert.equal(lowCoverage.decision.recommendation, 'hold');
  assert.ok(lowCoverage.decision.reasons.includes('TRUST_COVERAGE_LOW'));
  const lowScore = assess({ T1: axis(2), T2: axis(2), T3: axis(2), T4: axis(2) });
  assert.equal(lowScore.decision.recommendation, 'hold');
  assert.ok(lowScore.decision.reasons.includes('TRUST_SCORE_BELOW_BUY'));
  const lowT3 = assess({ T1: axis(4), T2: axis(4), T3: axis(1), T4: axis(4) });
  assert.equal(lowT3.decision.recommendation, 'hold');
  assert.ok(lowT3.decision.reasons.includes('TRUST_T3_BELOW_BUY'));
});

test('点数外の警告が一つでもあれば名称付き理由で見送りにする', () => {
  const report = validateAndBuildReport(modernFixture({ warnings: [{ code: 'COPYRIGHT_INFRINGEMENT_GUIDANCE', evidence: '動画を一部だけ変えて完コピする具体手順を推奨している。' }] }),
    { ...settings, comparisonSettingsComplete: true });
  assert.equal(report.decision.recommendation, 'skip');
  assert.deepEqual(report.decision.reasons, ['WARNING_COPYRIGHT_INFRINGEMENT_GUIDANCE']);
});

test('未来の評価日時を保存しない', () => {
  const future = new Date(Date.now() + 86_400_000).toISOString();
  assert.throws(() => validateAndBuildReport(fixture({ evaluatedAt: future }), settings), /INVALID_REPORT/);
});

test('詳細評価と執筆ノートの必要な章を省かせない', () => {
  assert.throws(() => validateAndBuildReport(fixture({ reportMarkdown: reportMarkdown.replace('## 公平な反論', '## 反論なし') }), settings), /INVALID_CONTENT/);
  assert.throws(() => validateAndBuildReport(fixture({ writingReferenceMarkdown: writingReferenceMarkdown.replace('## 自分の記事への応用例', '## 応用なし') }), settings), /INVALID_CONTENT/);
});

test('項目別の根拠・採点理由・留保がない短文評価を拒否する', () => {
  const axes = structuredClone(fixture().axes);
  axes.Q.Q2.reason = '分かりやすい記事です。';
  assert.throws(() => validateAndBuildReport(fixture({ axes }), settings), /INVALID_AXES/);
});

test('同じ評価の同時保存を再利用し、異なる内容で同じIDを使わせない', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'report-store-'));
  const pair = await Promise.all([saveCodexReport({ input: fixture(), settings, baseDir }), saveCodexReport({ input: fixture(), settings, baseDir })]);
  assert.deepEqual(pair.map(item => item.status).sort(), ['reused', 'saved']);
  await assert.rejects(saveCodexReport({ input: fixture({ summary: '同じIDで異なる架空要約。' }), settings, baseDir }), /REPORT_ID_CONFLICT/);
  assert.equal((await listReports(baseDir)).length, 1);
});

test('本人が追記した執筆ノートを上書きしない', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'report-note-'));
  const saved = await saveCodexReport({ input: fixture(), settings, baseDir });
  await writeFile(saved.notePath, '本人の追記', 'utf8');
  const reused = await saveCodexReport({ input: fixture(), settings, baseDir });
  assert.equal(reused.status, 'reused'); assert.equal(await readFile(saved.notePath, 'utf8'), '本人の追記');
});

test('詳細評価mdを保存し、既存評価のmdも追記を壊さず補完する', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'report-markdown-'));
  const saved = await saveCodexReport({ input: fixture(), settings, baseDir });
  const markdown = await readFile(saved.evaluationPath, 'utf8');
  assert.match(markdown, /Q 記事品質：75\.0点/);
  assert.match(markdown, /元記事URL：https:\/\/note\.com\/example\/n\/example/);
  assert.match(markdown, /Q1 テーマと対象読者の明確さ：3\/4点/);
  assert.match(markdown, /購入判断：保留/);
  const { unlink } = await import('node:fs/promises');
  await unlink(saved.evaluationPath);
  assert.deepEqual(await backfillEvaluationMarkdowns(baseDir), { saved: 1, existing: 0 });
  assert.equal(await readFile(saved.evaluationPath, 'utf8'), markdown);
  await writeFile(saved.evaluationPath, '本人の追記', 'utf8');
  assert.deepEqual(await backfillEvaluationMarkdowns(baseDir), { saved: 0, existing: 1 });
  assert.equal(await readFile(saved.evaluationPath, 'utf8'), '本人の追記');
});

test('新形式の保存MarkdownにT軸と点数外警告を含める', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'report-trust-markdown-'));
  const input = modernFixture({ warnings: [{ code: 'FAKE_FOLLOWER_OR_SOCKPUPPET', evidence: 'サクラ用アカウントを複数作って反応を増やす方法を具体的に勧めている。' }] });
  const saved = await saveCodexReport({ input, settings: { ...settings, comparisonSettingsComplete: true }, baseDir });
  const markdown = await readFile(saved.evaluationPath, 'utf8');
  assert.match(markdown, /T 信頼性：75\.0点/);
  assert.match(markdown, /T1 実体・実用性：3\/4点/);
  assert.match(markdown, /サクラ・フォロワー購入の推奨/);
});

test('同じURLを別IDや追跡パラメータで二重保存しない', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'report-dedup-'));
  await saveCodexReport({ input: fixture(), settings, baseDir });
  const second = fixture({ id: 'note-other-id', article: { ...fixture().article, url: 'https://note.com/example/n/example?utm_source=test' } });
  await assert.rejects(saveCodexReport({ input: second, settings, baseDir }), /DUPLICATE_URL/);
  assert.equal((await listReports(baseDir)).length, 1);
});

test('既存の評価をURL索引へ移してから重複を止める', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'report-migrate-'));
  const saved = await saveCodexReport({ input: fixture(), settings, baseDir });
  const { rm } = await import('node:fs/promises');
  await rm(join(baseDir, 'url-index'), { recursive: true });
  const second = fixture({ id: 'note-another-id' });
  await assert.rejects(saveCodexReport({ input: second, settings, baseDir }), /DUPLICATE_URL/);
  assert.equal((await readFile(saved.reportPath, 'utf8')).includes('note-sample-20260919'), true);
});

test('閲覧APIは一覧・詳細・mdだけをGETで返し、パストラバーサルを拒否する', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'report-api-'));
  await saveCodexReport({ input: fixture(), settings, baseDir });
  const call = async (url, method = 'GET', body = '', requestHeaders = {}) => {
    const responseHeaders = {}, chunks = []; let status = null;
    const response = { setHeader: (key, value) => { responseHeaders[key.toLowerCase()] = value; },
      writeHead: (value, values = {}) => { status = value; Object.entries(values).forEach(([key, val]) => { responseHeaders[key.toLowerCase()] = val; }); },
      end: value => { if (value) chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(value)); } };
    await handleRequest({ method, url, headers: { host: 'localhost:4173', ...requestHeaders }, text: async () => body }, response, baseDir);
    return { status, headers: responseHeaders, body: Buffer.concat(chunks).toString('utf8') };
  };
  const list = await call('/api/reports'); assert.equal(list.status, 200); assert.equal(JSON.parse(list.body).items.length, 1);
  assert.ok(Number.isInteger(JSON.parse(list.body).currentProjectSettingsVersion));
  assert.equal(JSON.parse(list.body).items[0].projectSettingsVersion, settings.version);
  assert.equal((await call('/api/reports/note-sample-20260919')).status, 200);
  assert.equal((await call('/api/reports/note-sample-20260919/writing-note')).headers['content-type'], 'text/markdown; charset=utf-8');
  const evaluation = await call('/api/reports/note-sample-20260919/evaluation');
  assert.equal(evaluation.headers['content-type'], 'text/markdown; charset=utf-8');
  assert.match(evaluation.body, /購入判断：保留/);
  assert.equal((await call('/api/reports/%2e%2e%2fsecret')).status, 404);
  assert.equal((await call('/api/reports', 'POST')).status, 405);
  assert.deepEqual(JSON.parse((await call('/api/favorites')).body).favorites, []);
  const articleUrl = fixture().article.url;
  const favorite = await call('/api/favorites', 'POST', JSON.stringify({ url: articleUrl, favorite: true }), {
    origin: 'http://localhost:4173', 'content-type': 'application/json' });
  assert.equal(favorite.status, 200);
  assert.deepEqual(JSON.parse(favorite.body).favorites, [articleUrl]);
  assert.deepEqual(JSON.parse((await call('/api/favorites')).body).favorites, [articleUrl]);
  assert.equal((await call('/api/favorites', 'POST', JSON.stringify({ url: articleUrl, favorite: false }), {
    origin: 'http://localhost:4173', 'content-type': 'application/json' })).status, 200);
  assert.deepEqual(JSON.parse((await call('/api/favorites')).body).favorites, []);
  assert.equal((await call('/api/favorites', 'POST', JSON.stringify({ url: articleUrl, favorite: true }), {
    origin: 'https://attacker.example', 'content-type': 'application/json' })).status, 403);
  assert.equal((await call('/api/favorites', 'POST', JSON.stringify({ url: 'https://example.com/article', favorite: true }), {
    origin: 'http://localhost:4173', 'content-type': 'application/json' })).status, 400);
});
