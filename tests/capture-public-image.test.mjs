import test from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { capturePublicImage } from '../src/acquisition/capture-public-image.mjs';
import { readPublicDom } from '../src/acquisition/read-public-dom.mjs';
import { loadPlaywright } from '../scripts/load-playwright.mjs';

function fixture({ current, loaded = true, changedSource = false } = {}) {
  let screenshots = 0, observations = 0;
  const extraction = { status: 'extracted', publicImageIndices: [2] };
  const locator = { evaluate: async () => ({ loaded,
    src: changedSource && observations++ ? 'changed' : 'public' }), scrollIntoViewIfNeeded: async () => {},
    screenshot: async () => { screenshots++; } };
  const page = { locator: selector => {
    assert.equal(selector, 'img');
    return { nth: index => { assert.equal(index, 2); return locator; } };
  }, evaluate: async () => current ?? extraction };
  return { page, options: { site: 'brain', boundary: 'ここから先は', ordinal: 0, extraction },
    screenshots: () => screenshots };
}

test('無料範囲で確認していない画像番号は撮影しない', async () => {
  const f = fixture();
  for (const ordinal of [-1, 1, NaN, 0.5])
    await assert.rejects(capturePublicImage(f.page, { ...f.options, ordinal }), /PUBLIC_IMAGE_NOT_CONFIRMED/);
  await assert.rejects(capturePublicImage(f.page, { ...f.options,
    extraction: { status: 'needs_confirmation', publicImageIndices: [2] } }), /PUBLIC_IMAGE_NOT_CONFIRMED/);
  assert.equal(f.screenshots(), 0);
});

test('スクロール後に購入境界・公開画像一覧が変わったら撮影しない', async () => {
  for (const current of [{ status: 'needs_confirmation' }, { status: 'extracted', publicImageIndices: [3] }]) {
    const f = fixture({ current });
    await assert.rejects(capturePublicImage(f.page, f.options), /PUBLIC_IMAGE_CHANGED/);
    assert.equal(f.screenshots(), 0);
  }
});

test('画像が未ロードなら既読や撮影成功にしない', async () => {
  const f = fixture({ loaded: false });
  await assert.rejects(capturePublicImage(f.page, f.options), /PUBLIC_IMAGE_NOT_LOADED/);
  assert.equal(f.screenshots(), 0);
});

test('スクロールで画像自体が差し替わったら撮影しない', async () => {
  const f = fixture({ changedSource: true });
  await assert.rejects(capturePublicImage(f.page, f.options), /PUBLIC_IMAGE_CHANGED/);
  assert.equal(f.screenshots(), 0);
});

test('TipsのYouTube再生アイコンが重なる公開ポスターを撮影できる', async t => {
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({ headless: true });
  let captureDirectory;
  t.after(async () => { if (captureDirectory) await rm(captureDirectory, { recursive: true, force: true }); await browser.close(); });
  const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
  const pixel = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="225"><rect width="400" height="225" fill="blue"/></svg>')}`;
  const play = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60"><circle cx="30" cy="30" r="30" fill="red"/></svg>')}`;
  await page.setContent(`<style>body{margin:0}.editer-content{position:relative;width:400px;height:255px;margin-top:30px}.youtube{position:relative;width:400px;height:225px}.youtube-play{position:absolute;width:60px;height:60px;left:170px;top:82px}section.purchase{height:30px}.detail-user{display:block}</style><article><div class="editer-content"><div class="youtube"><img src="${pixel}"><img class="youtube-play" src="${play}"></div><section class="purchase"><h2>購入境界</h2></section></div></article><div class="content-detail"><div class="detail-user"><div class="purchased-btn"><span class="badge">¥1980</span></div></div></div>`);
  const extraction = await page.evaluate(readPublicDom, { site: 'tips', boundary: '購入境界' });
  assert.equal(extraction.status, 'extracted');
  const result = await capturePublicImage(page, { site: 'tips', boundary: '購入境界', ordinal: 0,
    extraction });
  captureDirectory = dirname(result.path);
  assert.equal(result.parts.length, 1);
  assert.match(result.path, /article-public-image-/);
});

test('Brainの動画再生ボタンが重なる公開ポスターを固定ヘッダー外で撮影できる', async t => {
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({ headless: true });
  let captureDirectory;
  t.after(async () => { if (captureDirectory) await rm(captureDirectory, { recursive: true, force: true }); await browser.close(); });
  const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
  const pixel = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="blue"/></svg>')}`;
  await page.setContent(`<style>body{margin:0}.header{position:fixed;top:0;left:0;width:100%;height:77px;background:#333;z-index:10}.body{position:relative;padding-top:700px}.line{position:relative;width:640px;height:360px}.container{position:relative;width:640px;height:360px}.container img{width:640px;height:360px}.play{position:absolute;left:288px;top:148px;width:64px;height:64px}</style><header class="header"></header><div class="body"><div class="_line_fixture line"><div class="_container_fixture container"><img src="${pixel}"><button class="_playButton_fixture play" aria-label="再生"><svg width="64" height="64"><circle cx="32" cy="32" r="30" fill="red"/></svg></button></div></div><div class="_purchase_info_header_fixture">ここから先は</div><div class="_container_block_fixture"><span class="_price_fixture">¥1980</span></div></div>`);
  const extraction = await page.evaluate(readPublicDom, { site: 'brain', boundary: 'ここから先は' });
  assert.equal(extraction.status, 'extracted');
  const result = await capturePublicImage(page, { site: 'brain', boundary: 'ここから先は', ordinal: 0, extraction });
  captureDirectory = dirname(result.path);
  assert.equal(result.parts.length, 2);
  assert.match(result.path, /article-public-image-/);
});
