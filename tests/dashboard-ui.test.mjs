import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeServer } from '../src/app/server.mjs';
import { loadPlaywright } from '../scripts/load-playwright.mjs';
import { previousTokyoDay } from '../src/app/public/batch-view.mjs';

test('スマホのホームは評価一覧を先に表示し、新着を畳んで以前の構成へ戻す', async () => {
  const server = makeServer(await mkdtemp(join(tmpdir(), 'dashboard-ui-')));
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const browser = await loadPlaywright().chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const date = previousTokyoDay();
    const records = ['完成済みの架空記事', '画像確認中の架空記事', '反映確認中の架空記事'].map((title, i) => ({ id: `fixture-${i}`,
      article: { site: 'note', title, author: '表示テスト', url: `https://note.com/example/n/fixture${i}` },
      evaluatedAt: `${date}T15:00:00.000Z`, source: { scopeStatus: i === 1 ? 'partial' : 'verified_public', unreadImageCount: i === 1 ? 1 : 0, priceJPY: 980 },
      scores: { Q: { score: 80 }, F: { score: 70 }, M: { score: 60 } }, summary: '架空の記事を用いた画面表示の検証です。',
      decision: { recommendation: 'hold', reasons: [] }, projectSettingsVersion: 1 }));
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    const listing = { batchDate: date, scheduledAt: `${date}T14:00:00Z`, observedAt: `${date}T14:04:00Z`,
      new: { note: records.map(r => ({ site: 'note', title: r.article.title, url: r.article.url, genre: 'SNS' })) },
      stale: {}, sources: [], queue: { current: Object.fromEntries(records.map((r, i) => [r.article.url, { status: i === 1 ? 'pending' : 'evaluated', synced: i === 0 }])) } };
    let projectSettings = { version: 7, preferredArticlePriceJPY: 2000, maxArticlePriceJPY: 3000, comparisonSettingsComplete: true,
      knownKnowledgeDeclared: true, knownKnowledge: ['家計管理'], learningGapsDeclared: true,
      learningGaps: [{ priority: 'highest', item: 'スピXのプロフィール' }] };
    await page.route('**/api/**', route => {
      const url = new URL(route.request().url());
      let value;
      if (url.pathname === '/api/reports') value = { items: records, currentProjectSettingsVersion: 1 };
      else if (url.pathname === '/api/project-settings' && route.request().method() === 'POST') {
        const body = JSON.parse(route.request().postData());
        projectSettings = { ...projectSettings, ...body, version: projectSettings.version + 1,
          comparisonSettingsComplete: body.knownKnowledgeDeclared && body.learningGapsDeclared };
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(projectSettings) });
      }
      else if (url.pathname === '/api/project-settings') value = projectSettings;
      else if (url.pathname === '/api/favorites') value = { favorites: [] };
      else value = url.searchParams.get('date') === date ? listing : { observedAt: null, new: {} };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(value) });
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.locator('#reports .card').first().waitFor();
    await page.waitForFunction(() => document.querySelector('#project-settings-summary')?.textContent.includes('設定 v7'));
    assert.equal(await page.locator('#reports .card').count(), 3);
    assert.match(await page.locator('#count').innerText(), /評価 3件 \/ 全3件/);
    assert.equal(await page.locator('#fresh-section').getAttribute('open'), null);
    assert.equal(await page.locator('#known-knowledge').inputValue(), '家計管理');
    assert.equal(await page.locator('#learning-gaps-highest').inputValue(), 'スピXのプロフィール');
    await page.locator('#project-settings-section > summary').click();
    await page.locator('#known-knowledge').fill('家計管理の基礎\n新NISA');
    await page.locator('#project-settings-form button[type="submit"]').click();
    await page.waitForFunction(() => document.querySelector('#project-settings-summary')?.textContent.includes('設定 v8'));
    assert.deepEqual(projectSettings.knownKnowledge, ['家計管理の基礎', '新NISA']);
    assert.equal(projectSettings.learningGaps[0].priority, 'highest');
    assert.equal(await page.locator('#fresh .card').count(), 0);
    assert.equal(await page.locator('#batch-date').count(), 0);
    assert.equal(await page.locator('#history-section').evaluate(node => node.tagName), 'SECTION');
    assert.ok(await page.evaluate(() => Boolean(document.querySelector('#history-section').compareDocumentPosition(document.querySelector('#fresh-section')) & Node.DOCUMENT_POSITION_FOLLOWING)));
    assert.match(await page.locator('#reports [data-id="fixture-1"] .compact-score').innerText(), /部分評価・暫定75点/);
    await page.locator('#fresh-section > summary').click();
    await page.locator('#fresh [data-evaluation-state="complete"]').waitFor();
    assert.match(await page.locator('#fresh-count').innerText(), /評価完了 1\/3件 · 未完了 2件/);
    assert.match(await page.locator('#fresh [data-evaluation-state="partial"]').innerText(), /確認中・暫定75点/);
    assert.match(await page.locator('#fresh [data-evaluation-state="unverified"]').innerText(), /反映確認待ち/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2));
    await page.selectOption('#sort-filter', 'price-desc');
    assert.equal(await page.locator('#reports .card').count(), 3);
    await page.locator('#fresh-section > summary').click();
    await page.locator('#favorites-only').check();
    await page.waitForFunction(() => document.querySelector('#count').textContent.includes('評価 0件'));
    assert.equal(await page.locator('#fresh-section').getAttribute('open'), null);
    assert.equal(await page.locator('#reports .card').count(), 0);
    assert.equal(await page.locator('#fresh .card').count(), 0);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await new Promise(done => server.close(done)); }
});
