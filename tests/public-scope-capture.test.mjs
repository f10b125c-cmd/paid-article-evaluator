import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, mkdtemp, mkdir, copyFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadPlaywright } from '../scripts/load-playwright.mjs';
import { readPublicDom } from '../src/acquisition/read-public-dom.mjs';
import { capturePublicScope } from '../src/acquisition/capture-public-scope.mjs';
import { evaluationIdentity } from '../src/pipeline/evaluate.mjs';
import { publicReaderFailure } from '../src/acquisition/reader-error.mjs';

const fixture = `<style>body{margin:0;font:16px sans-serif}.body{position:relative;margin:20px;width:600px}
  ._line_a{height:100px}._line_b{height:720px;background:white}._content_fade_overlay_a{position:absolute;top:660px;height:160px;width:600px;background:linear-gradient(transparent,white);pointer-events:none}
  ._purchase_info_header_a{height:40px;background:red}._container_block_a{height:200px;background:red}
  #hidden{display:none}</style><div class=body><div class=_line_a>架空の公開本文。通常の文字です。</div>
  <div class=_line_b>${'<p>通常表示の公開文。フェードはそのまま撮影します。</p>'.repeat(13)}<p id=hidden>秘密の非表示本文</p></div>
  <div class=_content_fade_overlay_a></div><h2 class=_purchase_info_header_a>ここから先は有料</h2><section class=_container_block_a><span class=_price_a>¥980</span>購入後の秘密</section></div>`;
async function setup(t) {
  const { chromium } = loadPlaywright(), browser = await chromium.launch({ headless: true });
  t.after(() => browser.close()); const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  await page.setContent(fixture); const options = { site: 'brain', boundary: 'ここから先は' };
  const extraction = await page.evaluate(readPublicDom, options);
  assert.equal(extraction.coverage, 'partial_visible_text'); assert.deepEqual(extraction.visualScopeUnits, [1]);
  assert.ok(extraction.blocks.every(text => !text.includes('秘密')));
  return { page, options: { ...options, extraction } };
}
test('購入境界より前の表示ピクセルだけを分割撮影し、フェードや非表示状態を維持する', async t => {
  const { page, options } = await setup(t); const screenshot = page.screenshot.bind(page), clips = [];
  page.screenshot = async opts => {
    const top = await page.locator('h2').evaluate(e => e.getBoundingClientRect().top);
    assert.ok(opts.clip.y + opts.clip.height <= top); clips.push(opts.clip); return screenshot(opts);
  };
  const captured = await capturePublicScope(page, options); t.after(() => rm(dirname(captured.path), { recursive: true, force: true }));
  assert.equal(captured.kind, 'visible_public_scope'); assert.equal(captured.resolvedUnits, 1); assert.ok(captured.parts.length >= 2);
  assert.equal(await page.locator('#hidden').evaluate(e => getComputedStyle(e).display), 'none');
  assert.match(await page.locator('._content_fade_overlay_a').evaluate(e => getComputedStyle(e).backgroundImage), /linear-gradient/);
  const pixels = await Promise.all(captured.parts.map(part => readFile(part.path)));
  // Altering hidden/paid DOM data must not alter any captured public pixel.
  await page.locator('#hidden').evaluate(e => e.textContent = '別の秘密本文');
  await page.locator('._container_block_a').evaluate(e => e.lastChild.textContent = '別の購入後データ');
  const second = await capturePublicScope(page, options); t.after(() => rm(dirname(second.path), { recursive: true, force: true }));
  assert.equal(second.parts.length, pixels.length);
  for (let i = 0; i < pixels.length; i++) assert.deepEqual(await readFile(second.parts[i].path), pixels[i]);
});
test('末尾撮影の失敗を本文やURLなしの理由コードとして残す', () => {
  assert.deepEqual(publicReaderFailure(Error('PUBLIC_SCOPE_OBSCURED'), 'visible_scope_capture'),
    { code: 'PUBLIC_SCOPE_OBSCURED', stage: 'visible_scope_capture' });
  assert.deepEqual(publicReaderFailure(Error('private body and URL'), 'visible_scope_capture'),
    { code: 'PUBLIC_READ_FAILED', stage: 'visible_scope_capture' });
});
test('固定UIが重なる表示は確認済みにせず、通常のスクロールで避けられなければ停止する', async t => {
  const { page, options } = await setup(t);
  await page.evaluate(() => { const overlay = document.createElement('div'); overlay.style.cssText = 'position:fixed;inset:0;background:black;z-index:10000'; document.body.append(overlay); });
  await assert.rejects(capturePublicScope(page, options), /PUBLIC_SCOPE_OBSCURED/);
});
test('撮影中に購入境界が変わった場合は残りを処理せず失敗する', async t => {
  const { page, options } = await setup(t), screenshot = page.screenshot.bind(page);
  page.screenshot = async opts => { const result = await screenshot(opts); await page.locator('h2').evaluate(e => e.textContent = '構造が変わった'); return result; };
  await assert.rejects(capturePublicScope(page, options), /PUBLIC_SCOPE_CHANGED/);
});
test('Brainの横方向クリップは見えている範囲だけを撮影して補完できる', async t => {
  const { chromium } = loadPlaywright(), browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  await page.setContent(`<style>body{margin:0}.body{position:relative;margin:20px;width:600px;height:1200px;overflow:hidden}
    ._line_fixture{width:900px;height:100px;background:#ddd}._purchase_info_header_fixture{height:40px}
    ._container_block_fixture{height:100px}</style><div class="body"><div class="_line_fixture">公開範囲の一部だけが横にはみ出す。</div>
    <div class="_purchase_info_header_fixture">ここから先は</div><div class="_container_block_fixture"><span class="_price_fixture">¥980</span></div></div>`);
  const extraction = await page.evaluate(readPublicDom, { site: 'brain', boundary: 'ここから先は' });
  assert.equal(extraction.status, 'extracted');
  assert.deepEqual(extraction.omittedReasons, { clipped_horizontal: 1 });
  assert.equal(extraction.visualScopeUnits.length, 1);
  const captured = await capturePublicScope(page, { site: 'brain', boundary: 'ここから先は', extraction });
  t.after(() => rm(dirname(captured.path), { recursive: true, force: true }));
  assert.equal(captured.kind, 'visible_public_scope');
  assert.equal(captured.resolvedUnits, 1);
  assert.equal((await readFile(captured.path)).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
});
test('noteとTipsの縦クリップも購入境界内の可視範囲だけを撮影する', async t => {
  const { chromium } = loadPlaywright(), browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  const cases = [
    { site: 'note', boundary: 'ここから先は', url: 'https://note.com/example/n/free', html: `<article>
      <div class="note-common-styles__textnote-body" style="width:600px;height:300px;overflow:hidden">
        <p style="height:600px;background:#ddd">表示範囲の公開部分。隠れた部分を読み取らない。</p></div>
      <section class="note-paywall">ここから先は購入後の内容</section></article>` },
    { site: 'tips', boundary: 'この続きを見るには記事の購入が必要です', url: 'https://tips.jp/u/example/a/free', html: `<div class="content-detail">
      <div class="detail-user"><div class="purchased-btn"><span class="badge">¥1,980</span></div></div>
      <article><div class="editer-content" style="width:600px;height:300px;overflow:hidden"><section>
        <p style="height:600px;background:#ddd">表示範囲の公開部分。隠れた部分を読み取らない。</p>
        <section class="purchase"><h2>この続きを見るには記事の購入が必要です</h2></section></section></div></article></div>` },
  ];
  for (const item of cases) {
    await page.setContent(`<style>body{margin:0}</style>${item.html}`);
    const extraction = await page.evaluate(readPublicDom, { site: item.site, boundary: item.boundary });
    assert.equal(extraction.status, 'extracted');
    assert.deepEqual(extraction.omittedReasons, { clipped_vertical: 1 });
    assert.equal(extraction.visualScopeUnits.length, 1);
    const screenshot = page.screenshot.bind(page);
    page.screenshot = async options => {
      const boundaryTop = item.site === 'note'
        ? await page.locator('.note-paywall').evaluate(el => el.getBoundingClientRect().top)
        : await page.locator('section.purchase').evaluate(el => el.getBoundingClientRect().top);
      assert.ok(options.clip.y + options.clip.height <= boundaryTop);
      return screenshot(options);
    };
    let captured;
    try {
      captured = await capturePublicScope(page, { site: item.site, boundary: item.boundary, extraction });
      assert.equal(captured.kind, 'visible_public_scope');
      assert.equal((await readFile(captured.path)).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      const staged = { ...extraction, site: item.site, url: item.url, articleId: 'b'.repeat(64), title: '架空の公開記事',
        observedAt: new Date().toISOString(), status: 'staged', boundaryConfirmed: true, coverage: 'scoped_visible_text_and_pixels',
        omittedUnits: 0, imageCount: extraction.imageCount + 1,
        images: [{ ordinal: 0, kind: 'visible_public_scope', captureStatus: 'captured', parts: [{ file: 'image-000-000.png' }] }],
        scopeCapture: { site: item.site, originalCoverage: extraction.coverage, originalOmittedUnits: extraction.omittedUnits,
          originalOmittedReasons: extraction.omittedReasons, resolvedUnits: captured.resolvedUnits } };
      assert.equal(evaluationIdentity(staged).source.scopeStatus, 'verified_public');
    } finally {
      page.screenshot = screenshot;
      if (captured) await rm(dirname(captured.path), { recursive: true, force: true });
    }
  }
});
test('安全に撮影できない欠落理由や、PNGの証拠がないpixel完了指定を受け入れない', async t => {
  const { page, options } = await setup(t);
  await assert.rejects(capturePublicScope(page, { ...options, extraction: { ...options.extraction, omittedReasons: { transparent_descendant: 1 } } }), /NOT_CAPTURABLE/);
  const staged = { ...options.extraction, status: 'staged', boundaryConfirmed: true, articleId: 'a'.repeat(64), url: 'https://brain-market.com/u/test/a/example',
    coverage: 'scoped_visible_text_and_pixels', imageCount: 0, images: [] };
  assert.throws(() => evaluationIdentity(staged), /STAGING_SCOPE_UNCONFIRMED/);
  const withPixels = { ...staged, omittedUnits: 0, imageCount: 1,
    scopeCapture: { site: 'brain', originalCoverage: 'partial_visible_text', originalOmittedUnits: 1, originalOmittedReasons: { fade_overlap: 1 }, resolvedUnits: 1 },
    images: [{ kind: 'visible_public_scope', captureStatus: 'captured', parts: [{ file: 'image-000-000.png' }] }] };
  assert.equal(evaluationIdentity(withPixels).source.scopeStatus, 'verified_public');
  assert.equal(evaluationIdentity({ ...withPixels, scopeCapture: { ...withPixels.scopeCapture,
    originalOmittedReasons: { clipped_horizontal: 1 } } }).source.scopeStatus, 'verified_public');
  assert.throws(() => evaluationIdentity({ ...withPixels, scopeCapture: { ...withPixels.scopeCapture, originalOmittedReasons: {} } }), /STAGING_SCOPE_UNCONFIRMED/);
});
