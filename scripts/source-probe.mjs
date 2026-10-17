// 固定した公開URLの少数検証用。非公開API・認証・購入操作・AI送信を行わない。
import { probeCases } from './probe-cases.mjs';
import { loadPlaywright } from './load-playwright.mjs';
import { readPublicDom } from '../src/acquisition/read-public-dom.mjs';
import { validateExtraction } from '../src/acquisition/validate-extraction.mjs';
import { requestAllowed } from '../src/acquisition/request-policy.mjs';

const site = process.argv[2];
if (!Object.hasOwn(probeCases, site ?? '') || process.argv.length !== 3) {
  console.error('Usage: node scripts/source-probe.mjs brain|note|tips');
  process.exit(2);
}
const config = probeCases[site];
const start = Date.now();
let browser;
let stage = 'launch';
try {
  const { chromium } = loadPlaywright();
  browser = await chromium.launch({ headless: true, timeout: 15_000 });
  const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
  const page = await context.newPage();
  await context.route('**/*', async route => {
    const request = route.request();
    return requestAllowed({
      url: request.url(), method: request.method(),
      mainNavigation: request.isNavigationRequest() && request.frame() === page.mainFrame(),
    }, config.url) ? route.continue() : route.abort('blockedbyclient');
  });
  stage = 'navigate';
  const response = await page.goto(config.url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  if (!response || response.status() >= 400) throw new Error(`HTTP_${response?.status() ?? 'UNKNOWN'}`);
  stage = 'render';
  await page.locator(config.boundarySelector).first().waitFor({ state: 'visible', timeout: 30_000 });
  let previous, result;
  for (let attempt = 0; attempt < 6; attempt++) {
    const raw = await page.evaluate(readPublicDom, config);
    result = validateExtraction(raw);
    const signature = JSON.stringify(result);
    if (previous === signature) break;
    if (attempt === 5) result = { status: 'needs_confirmation', code: 'CONTENT_NOT_STABLE' };
    previous = signature;
    await page.waitForTimeout(500);
  }
  console.log(JSON.stringify({
    site, url: config.url, finalUrl: page.url(), httpStatus: response.status(),
    observedAt: new Date().toISOString(), elapsedMs: Date.now() - start,
    runtime: { platform: process.platform, node: process.version, playwright: '1.62.1' },
    ...result,
  }, null, 2));
  if (result.status === 'needs_confirmation') process.exitCode = 1;
} catch (error) {
  const message = String(error.message ?? '');
  const code = error.name === 'TimeoutError' ? 'TIMEOUT'
    : message.match(/\b(?:HTTP_[A-Z\d_]+|PLAYWRIGHT_NOT_INSTALLED)\b/)?.[0]
    ?? (stage === 'launch' ? 'BROWSER_LAUNCH_FAILED' : 'READING_FAILED');
  console.error(JSON.stringify({ site, status: 'failed', stage, code, elapsedMs: Date.now() - start }));
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
}
