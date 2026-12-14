import { axisLabels, groupLabels } from './axis-labels.mjs';
import { axisScoreOfFive, compactScoreText, overallScore, overallScoreWeights, scoreTier } from './display-score.mjs';
import { sortCards } from './sort-cards.mjs';
import { groupByTokyoDate } from './date-groups.mjs';
import { previousTokyoDay, articleEvaluationState, summarizeBatch } from './batch-view.mjs';

const $ = selector => document.querySelector(selector);
const labels = { buy: '購入推奨', hold: '保留', skip: '見送り' };
const reasonLabels = {
  OVER_BUDGET: '購入上限3,000円を超えています', LOW_QUALITY: '無料部分の記事品質が基準未満です',
  LOW_FIT: '現在のプロジェクトとの適合が基準未満です', SOURCE_SCOPE_INCOMPLETE: '無料部分を最後まで確認できていません',
  MEDIA_SCOPE_UNCONFIRMED: '未読の画像が評価に影響する可能性があります', LOW_COVERAGE: '判断できない評価軸が多く残っています',
  PRICE_REFRESH_REQUIRED: '価格が未確認、または確認から24時間以上経っています',
  PROJECT_COMPARISON_INCOMPLETE: 'プロジェクトの比較条件に未回答があります',
  OVER_PREFERRED_BUDGET: '通常予算の2,000円を超えています', SCORE_BELOW_BUY: '記事の質か適合が購入基準に届いていません',
  PAID_OFFER_UNCLEAR: '有料部分で得られるものが十分に明確ではありません',
  EXPECTED_NOVELTY_UNKNOWN_OR_ABSENT: '既知の内容との差が確認できません', BUY_CRITERIA_MET: '現在の購入条件を満たしています',
  TRUST_COVERAGE_LOW: 'Tの評価可能割合が80%未満です', TRUST_SCORE_BELOW_BUY: 'Tの重み付き点が70点未満です',
  TRUST_T3_BELOW_BUY: 'T3の点数が2点未満です',
  ALREADY_OWNED: '購入済みの記事なので、買い直しを避けます',
  POSSIBLY_ALREADY_OWNED: '購入済み一覧の題名・作者と一致する可能性があります。元記事で同一性を確認してください',
};
let reports = [];
let discovery = null;
let favorites = new Set();
let currentSettingsVersion = null;
const selectedBatchDate = previousTokyoDay();
let renderFresh = () => {};
const siteNames = { brain: 'Brain', note: 'note', tips: 'Tips' };
const short = value => { const chars = Array.from(String(value ?? '').replace(/\s+/g, ' ').trim()); return chars.length > 60 ? `${chars.slice(0, 60).join('')}…` : chars.join(''); };
const pendingSummary = '公開無料部分はまだ未評価です。内容の概要と点数は評価後に表示します。';
const ineligibleReasons = { free: '無料記事', subscription: '月額商品', bundle: 'セット商品', owned: '購入済み', not_article: '単発記事ではありません', deleted: '記事削除（HTTP 404）', copy_guard_suspected: 'コピー防止の疑い（COPY_GUARD_SUSPECTED）' };
const gapPriorityFields = [['highest', '#learning-gaps-highest'], ['next', '#learning-gaps-next'], ['future', '#learning-gaps-future']];
const linesOf = value => value.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
function syncProjectSettingsFormState() {
  $('#known-knowledge').disabled = !$('#known-knowledge-declared').checked;
  for (const [, selector] of gapPriorityFields) $(selector).disabled = !$('#learning-gaps-declared').checked;
}
function renderProjectSettings(settings) {
  $('#known-knowledge-declared').checked = settings.knownKnowledgeDeclared;
  $('#known-knowledge').value = settings.knownKnowledge.join('\n');
  $('#learning-gaps-declared').checked = settings.learningGapsDeclared;
  for (const [priority, selector] of gapPriorityFields) {
    $(selector).value = settings.learningGaps.filter(gap => gap.priority === priority).map(gap => gap.item).join('\n');
  }
  $('#project-settings-summary').textContent = `設定 v${settings.version}・${settings.comparisonSettingsComplete ? '比較条件は登録済み' : '比較条件の登録が必要'}`;
  $('#project-settings-status').textContent = '';
  syncProjectSettingsFormState();
}
$('#known-knowledge-declared').addEventListener('change', syncProjectSettingsFormState);
$('#learning-gaps-declared').addEventListener('change', syncProjectSettingsFormState);
$('#project-settings-form').addEventListener('submit', async event => {
  event.preventDefault();
  const status = $('#project-settings-status'), button = $('#project-settings-form button[type="submit"]');
  button.disabled = true; status.textContent = '保存中…';
  const payload = {
    knownKnowledgeDeclared: $('#known-knowledge-declared').checked,
    knownKnowledge: $('#known-knowledge-declared').checked ? linesOf($('#known-knowledge').value) : [],
    learningGapsDeclared: $('#learning-gaps-declared').checked,
    learningGaps: $('#learning-gaps-declared').checked
      ? gapPriorityFields.flatMap(([priority, selector]) => linesOf($(selector).value).map(item => ({ priority, item }))) : [],
  };
  try {
    const response = await fetch('/api/project-settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const saved = await response.json();
    if (!response.ok) throw new Error(saved.error ?? 'SAVE_FAILED');
    renderProjectSettings(saved); currentSettingsVersion = saved.version;
    status.textContent = '保存しました。過去の評価は自動で変更されません。';
  } catch { status.textContent = '保存できませんでした。入力内容を確認して再試行してください。'; }
  finally { button.disabled = false; }
});
fetch('/api/project-settings').then(async response => {
  if (!response.ok) throw new Error('SETTINGS_READ_FAILED');
  renderProjectSettings(await response.json());
}).catch(() => { $('#project-settings-summary').textContent = '設定を読み込めませんでした'; });
function genreOf(title) {
  const value = String(title ?? '');
  if (/スピ|占い|引き寄せ|運勢/u.test(value)) return 'スピ';
  if (/家計|節約|固定費|貯金/u.test(value)) return '家計管理';
  if (/NISA|投資|配当|株/u.test(value)) return '投資';
  if (/子育て|育児|楽天ROOM/u.test(value)) return '子育て・楽天';
  if (/転職|就職|TikTok/u.test(value)) return '転職・動画';
  if (/Threads|スレッズ|X運用|SNS|アフィリエイト/u.test(value)) return 'SNS運用';
  if (/AI|ChatGPT|Claude|Grok/u.test(value)) return 'AI活用';
  return 'ジャンル未確認';
}
const el = (tag, text, className) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; };
function appendInline(node, text) {
  for (const part of text.split(/(\*\*[^*]+\*\*)/g)) {
    if (!part) continue;
    node.append(/^\*\*[^*]+\*\*$/.test(part) ? el('strong', part.slice(2, -2)) : document.createTextNode(part));
  }
}
function renderMarkdown(text) {
  const root = el('div', undefined, 'markdown'); let list = null;
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd();
    if (!line.trim()) { list = null; continue; }
    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) { list = null; root.append(el(`h${heading[1].length + 1}`, heading[2])); continue; }
    const ordered = line.match(/^\d+\.\s+(.+)$/), unordered = line.match(/^-\s+(.+)$/);
    if (ordered || unordered) {
      const tag = ordered ? 'ol' : 'ul';
      if (!list || list.tagName.toLowerCase() !== tag) { list = el(tag); root.append(list); }
      const item = el('li'); appendInline(item, (ordered ?? unordered)[1]); list.append(item); continue;
    }
    list = null; const paragraph = el('p'); appendInline(paragraph, line); root.append(paragraph);
  }
  return root;
}
function renderAxes(report) {
  const root = el('section', undefined, 'axis-section');
  root.append(el('h3', '項目別の採点と評価'), el('p', '各項目は5点満点。保存済みの0〜4点を同じ割合で換算し、小数第1位まで表示しています。未評価は0点にせず、集計から除外します。', 'detail-meta'));
  for (const group of ['Q', 'F', 'M', 'T']) {
    const section = el('section', undefined, 'axis-group');
    section.append(el('h4', `${group} ${groupLabels[group]}：${group === 'T' && report.scores.T?.score == null ? '未評価' : `${score(report.scores[group])}/100点`}`));
    const list = el('div', undefined, 'axis-list');
    const items = report.axes[group] ?? Object.fromEntries(['T1','T2','T3','T4'].map(id => [id, {
      score: null, reason: 'この評価はT導入前に保存されたため、過去評価を再計算していません。',
    }]));
    for (const [id, item] of Object.entries(items)) {
      const card = el('article', undefined, 'axis-card'), header = el('div', undefined, 'axis-card-header');
      const fivePointScore = axisScoreOfFive(item.score);
      header.append(el('strong', `${id} ${axisLabels[id] ?? id}`), el('span', fivePointScore === null ? '未評価' : `${fivePointScore}/5点`, 'axis-score'));
      card.append(header, el('p', item.reason)); list.append(card);
    }
    section.append(list); root.append(section);
  }
  const warnings = el('section', undefined, 'warning-section');
  warnings.append(el('h4', '点数とは別の補足警告'));
  const warningNames = { UNQUALIFIED_DIVINATION_OR_TREATMENT: '資格・実績のない占い鑑定販売・施術の推奨',
    FAKE_FOLLOWER_OR_SOCKPUPPET: 'サクラ・フォロワー購入の推奨', FABRICATED_LIVED_EXPERIENCE: '実体験を偽るキャラ設計',
    COPYRIGHT_INFRINGEMENT_GUIDANCE: '著作権侵害の指南' };
  if (report.warnings === undefined) warnings.append(el('p', '旧評価のため警告は未判定です。'));
  else if (!report.warnings.length) warnings.append(el('p', '該当する警告はありません。'));
  else {
    const warningList = el('ul');
    for (const warning of report.warnings) warningList.append(el('li', `${warningNames[warning.code] ?? warning.code}：${warning.evidence}`));
    warnings.append(warningList);
  }
  root.append(warnings);
  return root;
}
const score = value => value?.score === null || value?.score === undefined ? '—' : value.score.toFixed(1);
function renderMiniGraph(scores, className = '') {
  const graph = el('div', undefined, `mini-graph ${className}`.trim());
  for (const [key, name] of [['Q', '記事品質'], ['F', 'あなたへの適合'], ['M', '販売設計'], ['T', '信頼性']]) {
    const value = scores?.[key]?.score;
    const row = el('div', undefined, `mini-metric metric-${key.toLowerCase()}`);
    const heading = el('div', undefined, 'metric-heading');
    heading.append(el('span', name), el('strong', Number.isFinite(value) ? `${value.toFixed(1)}/100` : '未評価'));
    const track = el('div', undefined, 'metric-track');
    track.setAttribute('aria-hidden', 'true');
    const fill = el('span', undefined, 'metric-fill');
    fill.style.width = `${Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0}%`;
    track.append(fill); row.append(heading, track); graph.append(row);
  }
  return graph;
}
function renderCardScores(scores) {
  const row = el('div', undefined, 'card-scores');
  for (const [key, label] of [['Q', '記事品質'], ['F', '適合'], ['M', '販売設計']]) {
    const item = el('span', undefined, `card-score metric-${key.toLowerCase()}`);
    item.append(el('span', label), el('strong', compactScoreText(scores?.[key]?.score)));
    row.append(item);
  }
  return row;
}
function favoriteButton(url) {
  const active = favorites.has(url), button = el('button', active ? '★' : '☆', `favorite-toggle${active ? ' is-favorite' : ''}`);
  button.type = 'button'; button.setAttribute('aria-pressed', String(active));
  button.setAttribute('aria-label', active ? 'お気に入りを解除' : 'お気に入りに追加');
  button.title = active ? 'お気に入りを解除' : 'お気に入りに追加';
  button.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); toggleFavorite(url); });
  return button;
}
async function toggleFavorite(url) {
  const favorite = !favorites.has(url), status = $('#favorite-status');
  status.textContent = 'お気に入りを保存しています…';
  try {
    const response = await fetch('/api/favorites', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, favorite }) });
    const data = await response.json();
    if (!response.ok || !Array.isArray(data.favorites)) throw new Error('SAVE_FAILED');
    favorites = new Set(data.favorites);
    status.textContent = favorite ? 'お気に入りに登録しました。' : 'お気に入りを解除しました。';
    draw();
  } catch {
    status.textContent = 'お気に入りを保存できませんでした。通信状態を確認してください。';
  }
}
function priceTag(report, item) {
  const price = report?.source?.priceJPY ?? item?.priceJPY;
  return el('span', Number.isSafeInteger(price) && price > 0
    ? `取得時 ¥${price.toLocaleString('ja-JP')}` : '取得時価格 未取得', 'captured-price');
}
function acquisitionInfo(item, report, site, kind = 'new') {
  const observedAt = item?.lastSeenAt ?? item?.lastListedAt ?? item?.observedAt ?? item?.priceObservedAt;
  const dates = [];
  if (observedAt) dates.push(observedAt);
  else if (item && discovery?.stale?.[`${site}_${kind}`] !== true && discovery?.observedAt) dates.push(discovery.observedAt);
  if (report?.evaluatedAt) dates.push(report.evaluatedAt);
  const value = dates.filter(date => Number.isFinite(Date.parse(date)))
    .sort((left, right) => Date.parse(right) - Date.parse(left))[0];
  if (value) return { value, label: '最終取得' };
  if (item?.firstSeenAt && Number.isFinite(Date.parse(item.firstSeenAt)))
    return { value: item.firstSeenAt, label: '初回確認' };
  return null;
}
function acquisitionTime(info) {
  if (!info) return null;
  const date = new Date(info.value);
  const time = el('time', `${info.label} ${date.toLocaleString('ja-JP', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })}`, 'last-acquired');
  time.dateTime = date.toISOString();
  time.title = `${info.label}：${date.toLocaleString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })}`;
  return time;
}
function priceAndTimestamp(report, item, site, kind = 'new') {
  const row = el('div', undefined, 'card-price-row');
  row.append(priceTag(report, item));
  const time = acquisitionTime(acquisitionInfo(item, report, site, kind));
  if (time) row.append(time);
  return row;
}
function card(report) {
  const partial = report.source?.scopeStatus !== 'verified_public' || report.source?.unreadImageCount !== 0;
  const total = overallScore(report.scores, report.evaluatedAt), tier = scoreTier(total);
  const node = el('article', undefined, `card compact-card score-${partial ? 'unrated' : tier}`); node.dataset.id = report.id;
  const purchase = report.currentPurchaseStatus?.status;
  const displayLabel = purchase === 'owned' ? '購入済み' : purchase === 'possible' ? '購入済みか確認' : labels[report.decision.recommendation];
  const badgeClass = purchase === 'owned' ? 'owned' : purchase === 'possible' ? 'possible-owned' : report.decision.recommendation;
  const genre = Object.values(discovery?.new ?? {}).flat().concat(Object.values(discovery?.popular ?? {}).flat())
    .find(item => item.url === report.article.url)?.genre ?? genreOf(report.article.title);
  const top = el('div', undefined, 'card-top');
  const meta = el('span', `${siteNames[report.article.site]} · ${genre}`, 'card-meta');
  const scoreAndFavorite = el('div', undefined, 'card-tools');
  scoreAndFavorite.append(el('strong', partial ? `部分評価${total === null ? '' : `・暫定${total}点`}` : total === null ? '未算出' : `${total}/100点`, 'compact-score'), favoriteButton(report.article.url));
  top.append(meta, scoreAndFavorite);
  const open = el('button', undefined, 'card-open'); open.type = 'button'; open.dataset.id = report.id;
  open.append(el('h2', report.article.title), renderCardScores(report.scores), el('p', short(report.summary), 'card-summary'),
    priceAndTimestamp(report, null, report.article.site), el('span', displayLabel, `badge ${badgeClass}`));
  if (Number.isInteger(currentSettingsVersion) && report.projectSettingsVersion !== currentSettingsVersion)
    open.append(el('small', '設定更新後の再評価待ち', 'stale-tag'));
  open.addEventListener('click', () => show(report.id)); node.append(top, open); return node;
}
function freshCard(item, reportByUrl) {
  const report = reportByUrl.get(item.url), total = report ? overallScore(report.scores, report.evaluatedAt) : null;
  const evaluationState = articleEvaluationState(item, report, discovery);
  const queueStatus = discovery?.queue?.current?.[item.url];
  const ineligible = evaluationState === 'ineligible';
  const needsReview = !report && queueStatus?.status === 'needs_review';
  const dismissed = evaluationState === 'dismissed';
  const node = el('article', undefined, `card compact-card ${evaluationState === 'complete' ? `score-${scoreTier(total)}` : 'score-unrated'}`);
  node.dataset.evaluationState = evaluationState;
  const top = el('div', undefined, 'card-top');
  top.append(el('span', `${siteNames[item.site]} · ${item.genre}`, 'card-meta'));
  const cardTools = el('div', undefined, 'card-tools');
  const scoreLabel = evaluationState === 'stale' ? '取得失敗・前回分' : evaluationState === 'partial' ? `確認中${total === null ? '' : `・暫定${total}点`}`
    : evaluationState === 'unverified' ? '反映確認待ち' : total === null ? '評価待ち' : `${total}/100点`;
  cardTools.append(el('strong', ineligible ? '対象外' : needsReview ? '保留ボックス' : dismissed ? '不要' : scoreLabel, 'compact-score'), favoriteButton(item.url));
  top.append(cardTools);
  const summary = ineligible ? `対象外：${ineligibleReasons[queueStatus.reason] ?? '商品種別を確認してください'}`
    : needsReview ? `タイトル確認待ち：${queueStatus.reason ?? '発信テーマとの関係を判断してください'}`
      : dismissed ? '不要と判断済みです。自動評価しません。' : report?.summary || pendingSummary;
  const title = report ? el('button', undefined, 'card-open') : el('a', undefined, 'card-open card-title-link');
  if (report) { title.type = 'button'; title.addEventListener('click', () => show(report.id)); }
  else { title.href = item.url; title.target = '_blank'; title.rel = 'noreferrer noopener'; }
  title.append(el('h2', item.title));
  if (report) title.append(renderCardScores(report.scores));
  title.append(el('p', short(summary), 'card-summary'), priceAndTimestamp(report, item, item.site));
  node.append(top, title);
  return node;
}
function reviewCard(item) {
  const cardNode = el('article', undefined, 'card compact-card review-card');
  const top = el('div', undefined, 'card-top');
  const tools = el('div', undefined, 'card-tools');
  tools.append(el('span', new Date(item.firstSeenAt).toLocaleDateString('ja-JP'), 'review-date'), favoriteButton(item.url));
  top.append(el('span', `${siteNames[item.site] ?? item.site} · ${item.genre ?? 'ジャンル未確認'}`, 'card-meta'), tools);
  const title = el('a', item.title, 'review-title'); title.href = item.url; title.target = '_blank'; title.rel = 'noreferrer noopener';
  const controls = el('div', undefined, 'review-actions');
  const needed = el('button', '評価する', 'review-needed'); needed.type = 'button';
  const unneeded = el('button', '不要', 'review-unneeded'); unneeded.type = 'button';
  needed.addEventListener('click', () => decideReview(item.url, 'needed', needed, unneeded));
  unneeded.addEventListener('click', () => decideReview(item.url, 'unneeded', unneeded, needed));
  controls.append(needed, unneeded);
  cardNode.append(top, title, el('p', item.reason, 'card-summary'), priceAndTimestamp(null, item, item.site), controls);
  return cardNode;
}
function dateGroup(group, renderItems, index, note = '', scoreOf = null, sortMode = 'original') {
  const section = el('details', undefined, 'date-group');
  if (index === 0) section.open = true;
  const summary = el('summary');
  summary.append(el('strong', group.label));
  if (scoreOf) {
    const scores = group.items.map(scoreOf).filter(Number.isFinite);
    const highCount = scores.filter(value => value >= 80).length;
    const middleCount = scores.filter(value => value >= 51 && value <= 79).length;
    const counts = el('span', undefined, 'date-group-counts');
    counts.append(el('span', `${group.items.length}件${note}`, 'date-total-count'),
      el('span', `80点以上 ${highCount}件`, 'date-high-count'),
      el('span', `51〜79点 ${middleCount}件`, 'date-middle-count'));
    for (const [site, label] of Object.entries(siteNames)) {
      const siteCount = group.items.filter(item => item.article?.site === site).length;
      counts.append(el('span', `${label} ${siteCount}件`, `date-site-count date-site-${site}`));
    }
    summary.append(counts);
  } else {
    summary.append(el('span', `${group.items.length}件${note}`));
  }
  const list = el('div', undefined, 'compact-list');
  const dateSortMode = sortMode === 'original' ? 'score-desc' : sortMode;
  const orderedItems = scoreOf ? sortCards(group.items, dateSortMode, { scoreOf }) : group.items;
  const fill = () => { if (!list.childElementCount) list.append(...orderedItems.map(renderItems)); };
  if (section.open) fill();
  section.addEventListener('toggle', () => { if (section.open) fill(); });
  section.append(summary, list);
  return section;
}
function groupedCards(items, dateOf, renderItem, scoreOf = null, sortMode = 'original') {
  return groupByTokyoDate(items, dateOf).map((group, index) => dateGroup(group, renderItem, index, '', scoreOf, sortMode));
}
async function decideReview(url, decision, button, sibling) {
  button.disabled = true; sibling.disabled = true; $('#review-status').textContent = '判断を保存しています…';
  try {
    const response = await fetch('/api/discovery/decision', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, decision }) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'SAVE_FAILED');
    discovery.queue = data.queue;
    $('#review-status').textContent = decision === 'needed' ? '評価待ちへ追加しました。次の定期実行で評価します。' : '不要として記録しました。自動評価しません。';
    draw();
  } catch {
    button.disabled = false; sibling.disabled = false;
    $('#review-status').textContent = '判断を保存できませんでした。通信状態を確認して、もう一度お試しください。';
  }
}
function draw() {
  const filter = $('#filter').value, site = $('#site-filter').value, query = $('#search').value.trim().toLocaleLowerCase('ja-JP');
  const favoritesOnly = $('#favorites-only').checked;
  const sortMode = $('#sort-filter').value;
  const filteredReports = reports.filter(item => (filter === 'all' || item.decision.recommendation === filter)
    && (site === 'all' || item.article.site === site)
    && (!favoritesOnly || favorites.has(item.article.url))
    && (!query || [item.article.title, item.article.author, item.summary].some(value => value?.toLocaleLowerCase('ja-JP').includes(query))));
  const shown = sortCards(filteredReports, sortMode, {
    scoreOf: report => overallScore(report.scores, report.evaluatedAt),
    priceOf: report => report.source?.priceJPY,
  });
  $('#reports').replaceChildren(...groupedCards(shown, report => report.evaluatedAt, card,
    report => overallScore(report.scores, report.evaluatedAt), sortMode));
  $('#count').textContent = `評価 ${shown.length}件 / 全${reports.length}件`;
  $('#notice').textContent = shown.length ? '' : '条件に合う評価済み記事はありません。';
  const reportByUrl = new Map(reports.map(report => [report.article.url, report]));
  const freshItems = [];
  for (const name of ['brain', 'note', 'tips']) {
    if (site !== 'all' && site !== name) continue;
    const filteredItems = (discovery?.new?.[name] ?? []).filter(item => (filter === 'all' || reportByUrl.get(item.url)?.decision.recommendation === filter)
      && (!favoritesOnly || favorites.has(item.url))
      && (!query || [item.title, item.genre].some(value => value.toLocaleLowerCase('ja-JP').includes(query))));
    freshItems.push(...filteredItems);
  }
  const freshScore = item => {
    const report = reportByUrl.get(item.url);
    return articleEvaluationState(item, report, discovery) === 'complete'
      ? overallScore(report.scores, report.evaluatedAt) : null;
  };
  const sortedFresh = sortCards(freshItems, sortMode, {
    scoreOf: freshScore,
    priceOf: item => reportByUrl.get(item.url)?.source?.priceJPY ?? item.priceJPY,
  });
  renderFresh = () => $('#fresh').replaceChildren(...(sortMode === 'original'
    ? groupByTokyoDate(sortedFresh, () => discovery?.scheduledAt ?? discovery?.observedAt)
      .map((group, index) => {
        const stale = group.items.some(item => discovery?.stale?.[`${item.site}_new`] === true);
        return dateGroup(group, item => freshCard(item, reportByUrl), index,
          stale ? ' · 前回取得分を含む' : '', freshScore, sortMode);
      })
    : sortedFresh.map(item => freshCard(item, reportByUrl))));
  if ($('#fresh-section').open) renderFresh();
  else $('#fresh').replaceChildren();
  const filteredReviewItems = (discovery?.queue?.reviewItems ?? []).filter(item => !favoritesOnly || favorites.has(item.url));
  const reviewItems = sortCards(filteredReviewItems, sortMode, { priceOf: item => item.priceJPY });
  $('#review-section').hidden = reviewItems.length === 0;
  $('#review-count').textContent = `${reviewItems.length}件の判断待ち`;
  $('#review-list').replaceChildren(...(sortMode === 'original'
    ? groupedCards(reviewItems, item => item.firstSeenAt, reviewCard)
    : reviewItems.map(reviewCard)));
  const allFresh = Object.values(discovery?.new ?? {}).flat();
  const summary = summarizeBatch(allFresh, reportByUrl, discovery);
  const failedSites = ['brain', 'note', 'tips'].filter(name => discovery?.stale?.[`${name}_new`] === true
    || (discovery?.sources ?? []).some(s => s.site === name && s.kind === 'new' && s.status === 'failed'));
  $('#fresh-count').textContent = discovery?.observedAt
    ? `評価完了 ${summary.complete}/${summary.total}件 · 未完了 ${summary.unfinished}件 · 対象外 ${summary.ineligible + summary.dismissed}件 · ${freshItems.length}件表示${summary.stale ? `（前回分${summary.stale}件）` : ''}${failedSites.length ? ` · 取得に問題：${failedSites.map(s => siteNames[s]).join('・')}` : ''}`
    : `${selectedBatchDate}の新着一覧は未取得です。別の日の一覧を前日分として表示しません。`;
}
async function show(id) {
  const response = await fetch(`/api/reports/${encodeURIComponent(id)}`); if (!response.ok) return;
  const report = await response.json(), body = $('#detail-body'); body.replaceChildren();
  const certaintyLabels = { high: '高', medium: '中', low: '低' };
  const purchase = report.currentPurchaseStatus;
  const displayLabel = purchase?.status === 'owned' ? '購入済み' : purchase?.status === 'possible' ? '購入済みか確認' : labels[report.decision.recommendation] ?? '対象外';
  const status = el('p', `${displayLabel}・評価時の判定確度 ${certaintyLabels[report.decision.certainty] ?? '不明'}`, `decision ${purchase?.status === 'owned' ? 'owned' : purchase?.status === 'possible' ? 'possible-owned' : report.decision.recommendation}`);
  const purchaseNotice = purchase?.status === 'owned'
    ? el('p', '共有された購入済み一覧と一致します。以下の点数と判定は評価時の記録です。買い直しは不要です。', 'purchase-notice')
    : purchase?.status === 'possible'
      ? el('p', '購入済み一覧の題名と作者が一致しています。同じ商品か元記事で確認するまで、購入を勧めません。', 'purchase-notice') : null;
  const total = overallScore(report.scores, report.evaluatedAt), weights = overallScoreWeights(report.evaluatedAt);
  const heading = el('h2', report.article.title), totalLine = el('p', total === null ? '総合点：未算出'
    : `総合点：${total}/100点（記事品質Q ${weights.quality * 100}%・適合F ${weights.fit * 100}%）`, 'detail-overall');
  const meta = el('p', report.article.site.toUpperCase(), 'detail-meta');
  const stale = Number.isInteger(currentSettingsVersion) && report.projectSettingsVersion !== currentSettingsVersion
    ? el('p', `この評価は設定v${report.projectSettingsVersion}で作成。現在はv${currentSettingsVersion}です。適合性と購入判断は再評価が必要です。`, 'stale-warning') : null;
  const reasons = el('ul', undefined, 'reasons');
  const warningNames = { UNQUALIFIED_DIVINATION_OR_TREATMENT: '資格・実績のない占い鑑定販売・施術の推奨',
    FAKE_FOLLOWER_OR_SOCKPUPPET: 'サクラ・フォロワー購入の推奨', FABRICATED_LIVED_EXPERIENCE: '実体験を偽るキャラ設計',
    COPYRIGHT_INFRINGEMENT_GUIDANCE: '著作権侵害の指南' };
  for (const code of report.decision.reasons) {
    const warning = code.startsWith('WARNING_') ? warningNames[code.slice('WARNING_'.length)] : null;
    reasons.append(el('li', warning ? `補足警告：${warning}` : reasonLabels[code] ?? (code.startsWith('AXIS_MINIMUM_') ? `${code.slice(-2)}の最低基準に届いていません` : code)));
  }
  const price = el('p', `評価時の価格：${report.source.priceJPY === null ? '未確認' : `¥${report.source.priceJPY.toLocaleString('ja-JP')}`}。価格確認：${report.source.priceObservedAt ? new Date(report.source.priceObservedAt).toLocaleString('ja-JP') : '未確認'}。現在の販売条件は元記事で再確認してください。`, 'detail-meta');
  const unreadImageLabel = report.source.unreadImageCount === null ? '未確認' : `${report.source.unreadImageCount}枚`;
  const scope = el('p', `対象：公開無料部分のみ（有料部分は未読）。読み取り範囲：${report.source.scopeStatus === 'verified_public' ? '確認済み' : '一部除外あり'}。未解析画像：${unreadImageLabel}。`, 'detail-meta');
  const original = el('a', report.article.url, 'article-url'); original.href = report.article.url; original.target = '_blank'; original.rel = 'noreferrer noopener';
  const originalRow = el('p', undefined, 'original-row'); originalRow.append(el('strong', '元記事URL：'), original);
  const evaluation = el('a', '詳細評価（.md）'); evaluation.href = `/api/reports/${encodeURIComponent(id)}/evaluation`; evaluation.className = 'note-link';
  const note = el('a', '執筆参考ノート（.md）'); note.href = `/api/reports/${encodeURIComponent(id)}/writing-note`; note.className = 'note-link';
  body.append(status, heading, totalLine, meta, renderMiniGraph(report.scores, 'detail-graph'));
  if (purchaseNotice) body.append(purchaseNotice);
  if (stale) body.append(stale);
  body.append(reasons, price, scope, originalRow, evaluation, note, renderAxes(report), renderMarkdown(report.reportMarkdown));
  $('#history-section').hidden = true; $('#fresh-section').hidden = true; $('#review-section').hidden = true; $('.toolbar').hidden = true; $('.score-guide').hidden = true; $('header').hidden = true; $('#detail').hidden = false; window.scrollTo(0, 0);
}
$('#close').addEventListener('click', () => { $('#detail').hidden = true; $('#history-section').hidden = false; $('#fresh-section').hidden = false; $('#review-section').hidden = false; $('.toolbar').hidden = false; $('.score-guide').hidden = false; $('header').hidden = false; draw(); window.scrollTo(0, 0); });
$('#filter').addEventListener('change', draw);
$('#fresh-section').addEventListener('toggle', () => {
  if ($('#fresh-section').open && !$('#fresh').childElementCount) renderFresh();
});
$('#site-filter').addEventListener('change', draw);
$('#favorites-only').addEventListener('change', draw);
$('#sort-filter').addEventListener('change', draw);
$('#search').addEventListener('input', draw);
try { const [reportResponse, discoveryResponse, favoritesResponse] = await Promise.all([fetch('/api/reports'), fetch(`/api/discovery?date=${selectedBatchDate}`), fetch('/api/favorites')]);
  if (!reportResponse.ok) throw new Error(); const data = await reportResponse.json();
  reports = data.items; currentSettingsVersion = data.currentProjectSettingsVersion;
  if (!favoritesResponse.ok) throw new Error(); favorites = new Set((await favoritesResponse.json()).favorites);
  if (discoveryResponse.ok) discovery = await discoveryResponse.json();
  draw(); }
catch { $('#notice').textContent = '評価を読み込めませんでした。'; $('#count').textContent = '読み込み失敗'; }
