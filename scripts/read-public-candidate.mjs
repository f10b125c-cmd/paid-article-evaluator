// Read only visible public copy before the site's purchase boundary. Text is stdout-only.
import { loadPlaywright } from './load-playwright.mjs';
import { readPublicDom } from '../src/acquisition/read-public-dom.mjs';
import { requestAllowed } from '../src/acquisition/request-policy.mjs';
import { publicReaderFailure } from '../src/acquisition/reader-error.mjs';
import { capturePublicImage } from '../src/acquisition/capture-public-image.mjs';

const [site, inputUrl, ...extra] = process.argv.slice(2);
const hosts = { brain: 'brain-market.com', note: 'note.com', tips: 'tips.jp' };
const captureArg = extra.length === 1 && /^--capture-image=(0|[1-9]\d{0,2})$/.test(extra[0]) ? extra[0] : null;
if (!Object.hasOwn(hosts, site) || !inputUrl || (extra.length && !captureArg)) {
  console.error('Usage: node scripts/read-public-candidate.mjs brain|note|tips https://<site>/<article-path> [--capture-image=<0-based ordinal>]');
  process.exit(2);
}
let url;
try { url = new URL(inputUrl); } catch { throw new Error('INVALID_URL'); }
if (url.protocol !== 'https:' || url.hostname !== hosts[site] || url.username || url.password || url.port || url.hash) {
  throw new Error('URL_OUTSIDE_ALLOWED_ARTICLE_HOST');
}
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
try {
  browser = await chromium.launch({ headless: true, timeout: 25_000 });
  stage = 'context_setup';
  const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
  const page = await context.newPage();
  await context.route('**/*', route => {
    const request = route.request();
    return requestAllowed({ url: request.url(), method: request.method(),
      mainNavigation: request.isNavigationRequest() && request.frame() === page.mainFrame() }, fixedUrl,
      allowedMainNavigationOrigins)
      ? route.continue() : route.abort('blockedbyclient');
  });
  stage = 'navigation';
  const response = await page.goto(fixedUrl, { waitUntil: 'commit', timeout: 60_000 });
  if (!response || response.status() !== 200) throw new Error(`HTTP_${response?.status() ?? 'UNKNOWN'}`);
  stage = 'body_wait';
  await page.locator(bodySelector).first().waitFor({ state: 'visible', timeout: 180_000 });
  stage = 'boundary_wait';
  if (site === 'note') {
    const legacy = await page.locator('.p-article__body').count();
    await page.locator(legacy ? '.p-article__body .o-paywall .m-paywallHeader__label' : 'article .note-paywall')
      .first().waitFor({ state: 'visible', timeout: 180_000 });
  } else {
    await page.locator(boundarySelector).first().waitFor({ state: 'visible', timeout: 180_000 });
  }
  const observedAt = new Date().toISOString();
  const boundary = site === 'tips' ? (await page.locator(boundarySelector).first().innerText()).trim() : boundaryText;
  stage = 'scope_validation';
  const result = await page.evaluate(readPublicDom, { site, boundary });
  if (result.status !== 'extracted') {
    console.log(JSON.stringify({ status: result.status, code: result.code, stage, site, url: page.url(), observedAt }));
    process.exitCode = 1;
  } else {
    let imageCapture;
    if (captureArg) {
      stage = 'image_capture';
      imageCapture = await capturePublicImage(page, { site, boundary,
        ordinal: Number(captureArg.split('=')[1]), extraction: result });
    }
    // 本文・HTML・ブラウザー状態は保存しない。明示指定した公開画像の一時PNGだけを返す。
    const { blocks, ...imageSummary } = result;
    console.log(JSON.stringify({ ...(imageCapture ? imageSummary : result), url: fixedUrl, resolvedUrl: page.url(), observedAt,
      ...(imageCapture ? { imageCapture } : {}) }));
  }
} catch (error) {
  console.error(JSON.stringify({ status: 'failed', site, url: fixedUrl,
    ...publicReaderFailure(error, stage) }));
  process.exitCode = 1;
} finally { await browser?.close().catch(() => {}); }
