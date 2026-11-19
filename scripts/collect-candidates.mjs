// 公開一覧の表示だけを読む。本文、画像、Cookie、購入済み情報は保存しない。
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadPlaywright } from './load-playwright.mjs';
import { assertPipelineLease } from '../src/operations/lease-guard.mjs';
import { appendUniqueListings, discoveryLimitReached, mergeDiscovery, normalizeListing } from '../src/discovery/model.mjs';
import { queueCounts, refreshEvaluationQueue } from '../src/discovery/evaluation-queue.mjs';
import { listReports, loadReportStates } from '../src/reports/report-store.mjs';
import { dueBatchDate, readBatch, saveBatch } from '../src/operations/batches.mjs';

const directory = resolve('.app-data/discovery'), statePath = resolve(directory, 'state.json');
// 2026-10-12: Public listing HTML can take over 70 seconds to finish rendering in Chromium.
// Keep enough time for the first product links to arrive before classifying a source as failed.
const navigationTimeoutMs = 60_000, listingReadyTimeoutMs = 90_000, pageTransitionTimeoutMs = 45_000;
const terms = [
  { query: 'スピリチュアル', genre: 'スピ' },
  { query: '家計管理', genre: '家計管理' },
  { query: 'X運用', genre: 'SNS運用' },
  { query: 'Threads', genre: 'SNS運用' },
];
const noteUrl = (query, kind) => `https://note.com/search?q=${encodeURIComponent(query)}&context=note_for_sale&mode=search${kind === 'new' ? '&sort=new' : ''}`;
const sources = [
  { site: 'brain', kind: 'new', label: 'Brain全体の新着', url: 'https://brain-market.com/search?order=new&searchType=new' },
  { site: 'brain', kind: 'popular', label: 'Brain全体の人気', url: 'https://brain-market.com/search?order=fav&searchType=fav' },
  ...['new', 'popular'].flatMap(kind => terms.map(term => ({ site: 'note', kind, label: `note ${term.query} ${kind}`, genreHint: term.genre,
    query: term.query, url: noteUrl(term.query, kind) }))),
  ...Array.from({ length: 8 }, (_, index) => ({ site: 'tips', kind: 'new', page: index + 1,
    label: `Tips有料新着${index + 1}ページ`, url: `https://tips.jp/search?page=${index + 1}&type=paid` })),
  { site: 'tips', kind: 'popular', label: 'Tipsランキング', url: 'https://tips.jp/search/ranking' },
];
const siteOption = process.argv.find(arg => arg.startsWith('--site='))?.slice('--site='.length);
if (siteOption && !['brain', 'note', 'tips'].includes(siteOption)) throw new Error('INVALID_SITE_OPTION');
const readLimit = (name, fallback) => {
  const argument = process.argv.find(arg => arg.startsWith(`--${name}=`));
  const value = argument ? Number(argument.slice(argument.indexOf('=') + 1)) : fallback;
  if (!Number.isInteger(value) || value < 0 || value > 80) throw new Error(`INVALID_${name.toUpperCase().replaceAll('-', '_')}`);
  return value;
};
const newLimit = readLimit('new-limit', 50), popularLimit = readLimit('popular-limit', 8);
if (newLimit === 0 && popularLimit === 0) throw new Error('AT_LEAST_ONE_DISCOVERY_LIMIT_REQUIRED');
let selectedSources = (siteOption ? sources.filter(source => source.site === siteOption) : sources)
  .filter(source => source.kind === 'new' ? newLimit > 0 : popularLimit > 0);
const selector = site => site === 'note' ? 'a[href^="https://note.com/"][href*="/n/"]'
  : 'a[href*="/u/"][href*="/a/"]';

async function readSourceOnce(context, source) {
  const page = await context.newPage();
  const observedAt = new Date().toISOString();
  try {
    // Tipsの一覧はDOMContentLoadedが遅れてもカードDOMが先に使える場合がある。
    // 応答開始で進み、その後カード・並び順・有料条件の検証を通ったときだけ成功にする。
    const response = await page.goto(source.url, {
      waitUntil: 'commit', timeout: navigationTimeoutMs,
    });
    const responseStatus = response?.status();
    // Brainの一覧はHTTP 202を返してからJavaScriptで一覧DOMへ進むことがある。
    // 202自体を成功とは扱わず、期待する一覧見出し・リンク・取得目標を下で確認する。
    const brainAcceptedResponse = source.site === 'brain' && responseStatus === 202;
    if (!response || (responseStatus !== 200 && !brainAcceptedResponse))
      throw new Error(`HTTP_${responseStatus ?? 'UNKNOWN'}`);
    if (brainAcceptedResponse) {
      const expectedHeading = source.kind === 'new' ? '新着記事' : '人気の記事';
      try {
        await page.waitForFunction(expected => [...document.querySelectorAll('h1,h2')]
          .some(node => (node.innerText || '').trim() === expected), expectedHeading,
        { timeout: listingReadyTimeoutMs });
      } catch {
        // JS challengeや確認画面から一覧へ進まない場合は、記事を読めたことにしない。
        throw new Error('BRAIN_LISTING_NOT_READY_AFTER_HTTP_202');
      }
    }
    // Tipsのカードリンクは空のオーバーレイで、DOMにはあってもvisible判定にならない。
    await page.locator(selector(source.site)).first().waitFor({ state: 'attached', timeout: listingReadyTimeoutMs });
    const initialLimit = source.site === 'note' && source.kind === 'new' ? Math.max(50, source.requestedCount ?? 50)
      : source.requestedCount ?? 80;
    const items = await readPageItems(page, source, observedAt, initialLimit);
    if (source.site === 'note' && source.kind === 'new') {
      // noteは無限スクロール。初期DOMの数件だけで成功扱いせず、検索語ごとに最大50件まで追加する。
      let stalledScrolls = 0;
      while (items.length < 50 && stalledScrolls < 3) {
        const before = items.length;
        await page.mouse.wheel(0, 1_400);
        await page.locator(selector('note')).last().scrollIntoViewIfNeeded();
        await page.waitForTimeout(1_200);
        const more = await readPageItems(page, source, observedAt, 50);
        const seen = new Set(items.map(item => item.url));
        for (const item of more) if (!seen.has(item.url)) { seen.add(item.url); items.push(item); }
        stalledScrolls = items.length === before ? stalledScrolls + 1 : 0;
      }
    }
    if (source.site === 'brain') {
      // Brainは20件ずつページ表示するため、50件確保まで通常のページ送りを使う。
      let currentPage = 1;
      const target = source.requestedCount ?? 50;
      while (items.length < target) {
        const nextPage = currentPage + 1;
        const firstHref = await page.locator(selector('brain')).first().getAttribute('href');
        const pageButton = page.getByRole('button', { name: String(nextPage), exact: true });
        if (await pageButton.count() === 0) break;
        await pageButton.click();
        const expectedOffset = String(nextPage * 20);
        await page.waitForFunction(expected => new RegExp(`(?:^|\\n)${expected}\\s*\\/\\s*[\\d,]+件中`, 'm').test(document.body.innerText),
          expectedOffset, { timeout: pageTransitionTimeoutMs });
        await page.waitForFunction(({ css, previous }) => document.querySelector(css)?.getAttribute('href') !== previous,
          { css: selector('brain'), previous: firstHref }, { timeout: pageTransitionTimeoutMs });
        await page.locator(selector('brain')).first().waitFor({ state: 'attached', timeout: listingReadyTimeoutMs });
        await verifyListing(page, source);
        const candidates = await readPageItems(page, source, new Date().toISOString(), 80);
        appendUniqueListings(items, candidates, target);
        currentPage = nextPage;
      }
      if (items.length < target) {
        const bodyText = await page.locator('body').innerText();
        const total = bodyText.match(/\d+\s*\/\s*([\d,]+)\s*件中/u)?.[1]?.replaceAll(',', '');
        if (!total || Number(total) > items.length) throw new Error(`BRAIN_TARGET_SHORTFALL_${items.length}_OF_${target}`);
      }
    }
    if (source.site === 'tips' && source.kind === 'new'
      && items.some(item => !Number.isSafeInteger(item.priceJPY) || item.priceJPY <= 0))
      throw new Error('TIPS_PAID_RESULT_PRICE_UNCONFIRMED');
    if (!items.length) throw new Error('NO_VALID_ARTICLE_LINKS');
    return { ...source, status: 'ok', observedAt, finalUrl: page.url(), items };
  } catch (error) {
    return { ...source, status: 'failed', observedAt, error: String(error.message || error).split('\n', 1)[0].slice(0, 180), items: [] };
  } finally { await page.close().catch(() => {}); }
}

async function verifyListing(page, source) {
  await page.waitForTimeout(350);
  const title = await page.title();
  const headings = await page.locator('h1,h2').allInnerTexts();
  const bodyText = await page.locator('body').innerText();
  if (source.site === 'brain' && !headings.includes(source.kind === 'new' ? '新着記事' : '人気の記事'))
    throw new Error('BRAIN_SORT_NOT_CONFIRMED');
  if (source.site === 'note' && (!title.includes(source.query) || !title.includes(source.kind === 'new' ? '新着' : '人気')
    || !title.includes('有料記事'))) throw new Error('NOTE_FILTER_NOT_CONFIRMED');
  if (source.site === 'tips' && source.kind === 'new') {
    const current = new URL(page.url());
    // Tips may canonicalize the first page by omitting page=1 or redirect to www.
    // Keep paid-filter and new-sort evidence mandatory while accepting those equivalent URLs.
    const validHost = current.hostname === 'tips.jp' || current.hostname === 'www.tips.jp';
    const pageValue = current.searchParams.get('page');
    const validPage = source.page === 1 ? pageValue === null || pageValue === '1'
      : pageValue === String(source.page ?? 1);
    // Tips' /search route is newest-first by default; the visible "新着順" control
    // can be absent from innerText even though selecting it keeps this same URL.
    const defaultNewest = !current.searchParams.has('sort') && !current.searchParams.has('order');
    const failedChecks = [
      ...(!validHost ? ['HOST'] : []),
      ...(current.pathname !== '/search' ? ['PATH'] : []),
      ...(current.searchParams.get('type') !== 'paid' ? ['PAID_FILTER'] : []),
      ...(!validPage ? ['PAGE'] : []),
      ...(!bodyText.includes('新着順') && !defaultNewest ? ['NEW_SORT_LABEL'] : []),
      ...(!bodyText.includes('有料') ? ['PAID_LABEL'] : []),
    ];
    if (failedChecks.length) throw new Error(`TIPS_FILTER_NOT_CONFIRMED:${failedChecks.join(',')}`);
  }
  if (source.site === 'tips' && source.kind === 'popular' && !bodyText.includes('ランキング'))
    throw new Error('TIPS_FILTER_NOT_CONFIRMED');
}

async function readPageItems(page, source, observedAt, limit = 80) {
  await verifyListing(page, source);
  const raw = await page.locator(selector(source.site)).evaluateAll((nodes, site) => nodes.slice(0, 80).map(node => {
    if (site !== 'tips') return {
      href: node.href, title: node.getAttribute('aria-label') || node.getAttribute('title') || '', text: node.innerText,
    };
    const card = node.closest('article') || node.closest('.list-group-item') || node.closest('.list-text');
    const titleLink = [...(card?.querySelectorAll('a[href*="/u/"][href*="/a/"]') ?? [])]
      .find(link => (link.innerText || '').trim().length >= 3);
    const genreLink = [...(card?.querySelectorAll('a[href*="/category/"]') ?? [])]
      .find(link => !new URL(link.href).pathname.endsWith('/ranking'));
    return {
      href: node.href,
      title: (node.innerText || titleLink?.innerText || node.getAttribute('aria-label') || node.getAttribute('title') || '').trim(),
      genre: (genreLink?.innerText || '').trim(),
      text: card?.innerText || node.innerText,
    };
  }), source.site);
  const seen = new Set(), items = [];
  for (const value of raw) {
    const item = normalizeListing(source.site, value, source.genreHint);
    if (item && !seen.has(item.url)) {
      seen.add(item.url);
      items.push({ ...item, observedAt, priceObservedAt: item.priceJPY === null ? null : observedAt });
      if (items.length >= limit) break;
    }
  }
  return items;
}

async function readSource(context, source) {
  let result;
  const retryDelaysMs = [5_000, 15_000];
  const errors = [];
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    if (attempt > 0) {
      const delay = retryDelaysMs[attempt - 1];
      console.log(`再試行 ${attempt + 1}/3 ${source.label} (${delay / 1000}秒待機)`);
      await new Promise(resolveDelay => setTimeout(resolveDelay, delay));
    }
    result = await readSourceOnce(context, source);
    if (result.status === 'ok') return { ...result, attemptCount: attempt + 1, retryErrors: errors };
    errors.push(result.error);
  }
  return { ...result, attemptCount: retryDelaysMs.length + 1, retryErrors: errors };
}

async function launchChromiumWithRetries(chromium) {
  const retryDelaysMs = [5_000, 15_000];
  let lastError;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    if (attempt > 0) {
      const delay = retryDelaysMs[attempt - 1];
      console.log(`Chromium起動を再試行 ${attempt + 1}/3 (${delay / 1000}秒待機)`);
      await new Promise(resolveDelay => setTimeout(resolveDelay, delay));
    }
    try { return await chromium.launch({ headless: true, timeout: 20_000 }); }
    catch (error) {
      lastError = error;
      console.error(`Chromium起動失敗 ${attempt + 1}/3: ${String(error.message || error).split('\n', 1)[0]}`);
    }
  }
  throw new Error(`CHROMIUM_LAUNCH_FAILED_AFTER_3_ATTEMPTS: ${String(lastError?.message || lastError).split('\n', 1)[0]}`);
}

let previous = null;
try { previous = JSON.parse(await readFile(statePath, 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const batchDate = process.argv.find(arg => arg.startsWith('--batch-date='))?.slice('--batch-date='.length) ?? dueBatchDate();
const oldBatch = await readBatch(batchDate);
const repair = process.argv.includes('--repair');
if (oldBatch && !repair) throw new Error('BATCH_ALREADY_COLLECTED_USE_REPAIR');
if (oldBatch && repair) selectedSources = selectedSources.filter(source =>
  oldBatch.coverage?.[`${source.site}_${source.kind}`]?.status !== 'target_reached');
if (!selectedSources.length) { console.log('今回の取得は完了済みです。再収集せず評価を続けてください。'); process.exit(0); }
const { chromium } = loadPlaywright();
const browser = await launchChromiumWithRetries(chromium);
const context = await browser.newContext({ acceptDownloads: false });
const results = [];
let tipsNewSequenceOpen = true;
try {
  for (const source of selectedSources) {
    if (source.site === 'tips' && source.kind === 'new' && source.page > 1 && !tipsNewSequenceOpen) {
      results.push({ ...source, status: 'skipped', observedAt: new Date().toISOString(), items: [],
        skipReason: '直前ページの取得失敗により、新着順の連続性を確認できないため' });
      console.log(`SKIP ${source.label}: ${results.at(-1).skipReason}`);
      continue;
    }
    if (source.site === 'tips' && source.kind === 'new' && source.page > 1
      && discoveryLimitReached(results, 'tips', 'new', newLimit)) {
      const observedCount = new Set(results.filter(result => result.site === 'tips' && result.kind === 'new' && result.status === 'ok')
        .flatMap(result => result.items.map(item => item.url))).size;
      results.push({ ...source, status: 'skipped', observedAt: new Date().toISOString(), items: [],
        skipReason: `新着の重複除去後に${observedCount}件を確保したため上限到達` });
      console.log(`SKIP ${source.label}: ${results.at(-1).skipReason}`);
      continue;
    }
    const requestedCount = source.site === 'tips' && source.kind === 'new'
      ? Math.max(1, newLimit - new Set(results.filter(result => result.site === 'tips' && result.kind === 'new' && result.status === 'ok')
        .flatMap(result => result.items.map(item => item.url))).size)
      : source.site === 'brain' ? (source.kind === 'new' ? newLimit : popularLimit)
        : source.site === 'note' && source.kind === 'new' ? Math.max(50, newLimit) : popularLimit;
    const result = await readSource(context, { ...source, requestedCount });
    results.push(result);
    if (source.site === 'tips' && source.kind === 'new' && source.page === 1 && result.status !== 'ok') tipsNewSequenceOpen = false;
    if (source.site === 'tips' && source.kind === 'new' && result.status !== 'ok') tipsNewSequenceOpen = false;
    console.log(`${result.status === 'ok' ? 'OK' : '失敗'} ${source.label}: ${result.items.length}件 (試行${result.attemptCount}回)${result.error ? ` (${result.error})` : ''}`);
  }
} finally { await browser.close(); }
const runAt = new Date().toISOString();
const state = mergeDiscovery(previous, results, runAt, { new: newLimit, popular: popularLimit });
state.latest = await saveBatch(state.latest, { date: batchDate, repair });
await mkdir(directory, { recursive: true, mode: 0o700 });
const temporary = `${statePath}.tmp-${process.pid}`;
await assertPipelineLease();
await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
await rename(temporary, statePath);
const queuePath = resolve(directory, 'evaluation-queue.json');
let oldQueue = null;
try { oldQueue = JSON.parse(await readFile(queuePath, 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const reports = await listReports();
const queue = refreshEvaluationQueue(oldQueue, state.latest, reports, runAt, { reportStates: await loadReportStates(reports) });
const temporaryQueuePath = `${queuePath}.tmp-${process.pid}`;
await assertPipelineLease();
await writeFile(temporaryQueuePath, `${JSON.stringify(queue, null, 2)}\n`, { mode: 0o600 });
await rename(temporaryQueuePath, queuePath);
const counts = queueCounts(queue);
for (const site of ['brain', 'note', 'tips'])
  console.log(`${site}: 新着${state.latest.new[site].length}件${state.latest.stale[`${site}_new`] ? '（前回取得分）' : ''} / 人気${state.latest.popular[site].length}件${state.latest.stale[`${site}_popular`] ? '（前回取得分）' : ''} / 持ち越し含む評価待ち${counts[site].pending}件`);
console.log(`保存先: ${statePath}`);
const missingGroups = ['brain', 'note', 'tips'].flatMap(site => ['new', 'popular']
  .filter(kind => selectedSources.some(source => source.site === site && source.kind === kind)
    && !results.some(result => result.site === site && result.kind === kind && result.status === 'ok'))
  .map(kind => `${site}:${kind}`));
const shortNewTargets = newLimit > 0 ? ['brain', 'note', 'tips'].filter(site => state.latest.new[site].length < newLimit) : [];
const failedSources = results.filter(result => result.status === 'failed');
if (missingGroups.length || shortNewTargets.length || failedSources.length) {
  if (missingGroups.length) console.error(`取得不能: ${missingGroups.join(', ')}`);
  if (shortNewTargets.length) console.error(`新着目標未達: ${shortNewTargets.map(site => `${site} ${state.latest.new[site].length}/${newLimit}件`).join(', ')}`);
  if (failedSources.length) console.error(`一部取得元が失敗: ${failedSources.map(source => `${source.label} (${source.error})`).join('; ')}`);
  process.exitCode = 1;
}
