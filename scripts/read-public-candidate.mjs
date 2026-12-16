// Read only visible public copy before the site's purchase boundary. Text is stdout-only.
import { loadPlaywright } from './load-playwright.mjs';
import { readPublicDom } from '../src/acquisition/read-public-dom.mjs';
import { publicReaderRequestAllowed } from '../src/acquisition/request-policy.mjs';
import { publicReaderFailure } from '../src/acquisition/reader-error.mjs';
import { capturePublicImage } from '../src/acquisition/capture-public-image.mjs';
import { settlePublicPage, warmPublicPage, publicSignature } from '../src/acquisition/settle-public-page.mjs';
import { capturePublicScope } from '../src/acquisition/capture-public-scope.mjs';
import { rm } from 'node:fs/promises';
import { writeSync } from 'node:fs';
import { dirname } from 'node:path';
import childProcess from 'node:child_process';
import { trackDetachedProcessGroups } from '../src/acquisition/detached-process-groups.mjs';

const browserProcessGroups = trackDetachedProcessGroups(childProcess);
process.once('exit', () => browserProcessGroups.kill('SIGKILL'));
let terminationTimer;
const deferTermination = signal => {
  if (terminationTimer) return;
  // Playwright's SIGTERM handler closes Chromium gracefully. If that stalls,
  // kill every tracked browser process group and exit instead of hanging.
  terminationTimer = setTimeout(() => {
    browserProcessGroups.kill('SIGKILL');
    try { writeSync(2, `${JSON.stringify({ status: 'failed', code: 'READER_TIMEOUT', stage })}\n`); } catch { /* stream closed */ }
    process.exit(signal === 'SIGINT' ? 130 : 143);
  }, 6_000);
  terminationTimer.unref();
};
process.on('SIGTERM', () => deferTermination('SIGTERM'));
process.on('SIGINT', () => deferTermination('SIGINT'));

const [site, inputUrl, ...extra] = process.argv.slice(2);
const hosts = { brain: 'brain-market.com', note: 'note.com', tips: 'tips.jp' };
const captureArg = extra.length === 1 && /^--capture-image=(0|[1-9]\d{0,2})$/.test(extra[0]) ? extra[0] : null;
const captureScope = extra.length === 2 && extra.includes('--capture-all-images') && extra.includes('--capture-visible-scope');
const captureAll = extra.length === 1 && extra[0] === '--capture-all-images' || captureScope;
if (!Object.hasOwn(hosts, site) || !inputUrl || (extra.length && !captureArg && !captureAll)) {
  console.error('Usage: node scripts/read-public-candidate.mjs brain|note|tips https://<site>/<article-path> [--capture-image=<0-based ordinal>|--capture-all-images [--capture-visible-scope]]');
  process.exit(2);
}
let url;
try { url = new URL(inputUrl); } catch { throw new Error('INVALID_URL'); }
if (url.protocol !== 'https:' || url.hostname !== hosts[site] || url.username || url.password || url.port || url.hash) {
  throw new Error('URL_OUTSIDE_ALLOWED_ARTICLE_HOST');
}
url.search = '';
const fixedUrl = url.href;
// Tips redirects its public article URLs to this first-party canonical host.
// Permit only that host and only the same article path; keep all other main-frame redirects blocked.
const allowedMainNavigationOrigins = site === 'tips' ? ['https://tips.jp.net'] : [];
const boundarySelector = {
  brain: '[class*="_purchase_info_header_"]',
  note: '.note-paywall, .o-paywall .m-paywallHeader__label',
  tips: 'article .editer-content section.purchase h2',
}[site];
const bodySelector = {
  brain: '.body',
  note: '.note-common-styles__textnote-body',
  tips: 'article .editer-content',
}[site];
const boundaryText = {
  brain: 'ここから先は',
  note: 'ここから先は',
}[site];

const { chromium } = loadPlaywright();
let browser;
let stage = 'browser_launch';
const capturedDirectories = [];
let capturesReturned = false;
let initializationBlocked = false;
let viewerQueryBlocked = false;
try {
  browser = await chromium.launch({ headless: true, timeout: 25_000 });
  stage = 'context_setup';
  const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
  const page = await context.newPage();
  await context.route('**/*', route => {
    const request = route.request();
    const allowed = publicReaderRequestAllowed({ url: request.url(), method: request.method(), body: request.postData(),
      mainNavigation: request.isNavigationRequest() && request.frame() === page.mainFrame() }, fixedUrl,
      allowedMainNavigationOrigins, { freshAnonymousContext: true });
    if (!allowed && site === 'note' && request.method() === 'POST'
      && ['https://note.com/api/v3/graphql/auth', 'https://graphql.note.com/graphql'].includes(request.url())) {
      initializationBlocked = true;
      if (request.url() === 'https://graphql.note.com/graphql') {
        try { viewerQueryBlocked ||= JSON.parse(request.postData())?.operationName === 'ViewerQuery'; }
        catch { /* Do not record request bodies. */ }
      }
    }
    return allowed ? route.continue() : route.abort('blockedbyclient');
  });
  stage = 'navigation';
  const response = await page.goto(fixedUrl, { waitUntil: 'commit', timeout: 60_000 });
  if (!response || response.status() !== 200) throw new Error(`HTTP_${response?.status() ?? 'UNKNOWN'}`);
  stage = 'body_wait';
  if (site === 'note') {
    await page.waitForFunction(selector => {
      const visible = e => e && e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0;
      return visible(document.querySelector(selector)) || [...document.querySelectorAll('h1,h2,h3,p')]
        .some(e => visible(e) && e.innerText.trim() === '申し訳ありません、ただ今障害が発生しております。');
    }, bodySelector, { timeout: 30_000 });
    const initial = await page.evaluate(readPublicDom, { site, boundary: boundaryText });
    if (initial.code === 'SITE_TEMPORARILY_UNAVAILABLE') throw new Error(initial.code);
  } else if (site === 'tips') {
    const bodyState = await page.waitForFunction(selector => {
      const visible = element => element && element.getBoundingClientRect().width > 0
        && element.getBoundingClientRect().height > 0 && getComputedStyle(element).visibility === 'visible'
        && getComputedStyle(element).display !== 'none';
      if (visible(document.querySelector(selector))) return 'body';
      const confirmation = [...document.querySelectorAll('button,a,[role="button"],input[type="button"],input[type="submit"]')]
        .some(element => visible(element) && /18歳以上/.test(element.innerText || element.value || ''));
      return confirmation ? 'age_confirmation' : false;
    }, bodySelector, { timeout: 180_000 });
    if (await bodyState.jsonValue() === 'age_confirmation') {
      if (process.env.ARTICLE_READER_AGE_CONFIRM_URL !== fixedUrl) throw new Error('BODY_OR_BOUNDARY_UNCONFIRMED');
      const confirmationSelector = 'button,a,[role="button"],input[type="button"],input[type="submit"]';
      const index = await page.locator(confirmationSelector).evaluateAll(elements => elements.findIndex(element => {
        const style = getComputedStyle(element), rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && style.visibility === 'visible' && style.display !== 'none'
          && /18歳以上/.test(element.innerText || element.value || '');
      }));
      if (index < 0) throw new Error('BODY_OR_BOUNDARY_UNCONFIRMED');
      await page.locator(confirmationSelector).nth(index).click({ timeout: 5_000 });
      await page.locator(bodySelector).first().waitFor({ state: 'visible', timeout: 180_000 });
    }
  } else await page.locator(bodySelector).first().waitFor({ state: 'visible', timeout: 180_000 });
  stage = 'boundary_wait';
  if (site === 'note') {
    const legacy = await page.locator('.p-article__body').count();
    await page.locator(legacy ? '.p-article__body .o-paywall .m-paywallHeader__label' : 'article .note-paywall')
      .first().waitFor({ state: 'visible', timeout: 180_000 });
  } else {
    await page.locator(boundarySelector).first().waitFor({ state: 'visible', timeout: 180_000 });
  }
  await page.waitForLoadState('load', { timeout: 30_000 });
  const observedAt = new Date().toISOString();
  const boundary = site === 'tips' ? (await page.locator(boundarySelector).first().innerText()).trim() : boundaryText;
  stage = 'scope_validation';
  let result = await settlePublicPage(page, { site, boundary });
  if (captureAll || captureArg) {
    await warmPublicPage(page, { site, boundary });
    result = await settlePublicPage(page, { site, boundary });
  }
  if (result.status !== 'extracted') {
    console.log(JSON.stringify({ status: result.status, code: result.code, stage, site, url: page.url(), observedAt }));
    process.exitCode = 1;
  } else {
    let imageCapture;
    let imageCaptures;
    if (captureArg) {
      stage = 'image_capture';
      imageCapture = await capturePublicImage(page, { site, boundary,
        ordinal: Number(captureArg.split('=')[1]), extraction: result });
    }
    if (captureAll) {
      // stageでは同じページの本文・境界・画像を使い、画像ごとの再読込を避ける。
      imageCaptures = [];
      for (let ordinal = 0; ordinal < result.imageCount; ordinal++) {
        stage = 'image_capture';
        try {
          const captured = await capturePublicImage(page, { site, boundary, ordinal, extraction: result });
          capturedDirectories.push(dirname(captured.path));
          imageCaptures.push(captured);
        } catch (error) {
          imageCaptures.push({ ordinal, status: 'unavailable', ...publicReaderFailure(error, stage), visuallyRead: false });
        }
      }
      stage = 'scope_validation';
      const current = await page.evaluate(readPublicDom, { site, boundary });
      if (current.status !== 'extracted') throw new Error(current.code);
      if (publicSignature(current) !== publicSignature(result)) throw new Error('PUBLIC_CONTENT_CHANGED');
      if (captureScope && result.visualScopeUnits?.length === result.omittedUnits && result.omittedUnits > 0
        && Object.keys(result.omittedReasons ?? {}).every(code => ['fade_overlap', 'clipped_horizontal', 'clipped_vertical'].includes(code))) {
        stage = 'visible_scope_capture';
        const capture = await capturePublicScope(page, { site, boundary, extraction: result });
        capturedDirectories.push(dirname(capture.path)); imageCaptures.push(capture);
        result.scopeCapture = { site, resolvedUnits: capture.resolvedUnits, originalCoverage: result.coverage,
          originalOmittedUnits: result.omittedUnits, originalOmittedReasons: result.omittedReasons };
        result.imageCount++; result.omittedUnits = 0; result.omittedReasons = {};
        result.coverage = 'scoped_visible_text_and_pixels';
      }
    }
    // 本文・HTML・ブラウザー状態は保存しない。明示指定した公開画像の一時PNGだけを返す。
    const { blocks, ...imageSummary } = result;
    console.log(JSON.stringify({ ...(imageCapture ? imageSummary : result), url: fixedUrl, resolvedUrl: page.url(), observedAt,
      ...(imageCapture ? { imageCapture } : {}), ...(imageCaptures ? { imageCaptures } : {}) }));
    capturesReturned = true;
  }
} catch (error) {
  const failure = publicReaderFailure(error, stage);
  if (failure.code === 'SITE_TEMPORARILY_UNAVAILABLE' && initializationBlocked)
    failure.code = viewerQueryBlocked ? 'NOTE_VIEWER_QUERY_CHANGED' : 'PUBLIC_PAGE_INITIALIZATION_BLOCKED';
  console.error(JSON.stringify({ status: 'failed', site, url: fixedUrl, ...failure }));
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  browserProcessGroups.kill('SIGKILL');
  browserProcessGroups.restore();
  clearTimeout(terminationTimer);
  if (!capturesReturned) await Promise.all(capturedDirectories.map(path => rm(path, { recursive: true, force: true })));
}
