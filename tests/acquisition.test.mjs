import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { loadPlaywright } from '../scripts/load-playwright.mjs';
import { readPublicDom } from '../src/acquisition/read-public-dom.mjs';
import { validateExtraction } from '../src/acquisition/validate-extraction.mjs';
import { requestAllowed } from '../src/acquisition/request-policy.mjs';
import { capturePublicImage } from '../src/acquisition/capture-public-image.mjs';
import { readFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

let browser, page;
before(async () => {
  const { chromium } = loadPlaywright();
  try { browser = await chromium.launch({ headless: true, timeout: 30_000 }); }
  catch { throw new Error('BROWSER_LAUNCH_FAILED: ブラウザ起動権限とChromium導入を確認してください'); }
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.route('**/*', route => route.abort());
  page = await context.newPage();
});
after(async () => { await browser?.close(); });

// すべて架空のHTML。実記事の転載・ネットワーク接続をテストに使わない。
const note = (content, paywall = '<span>¥ 980</span>') => `
  <nav>メニュー・¥100</nav><article class="p-article__body">
    <div class="note-common-styles__textnote-body">${content}</div>
    <section class="o-paywall"><div class="m-paywallHeader">
      <span class="m-paywallHeader__label">ここから先は</span></div>${paywall}</section>
    <div>レビュー・購入金額¥100</div></article><aside>関連記事¥3,980</aside>`;
const modernNote = (content, price = '550') => `<article>
  <div class="note-common-styles__textnote-body isolate">${content}</div>
  <section class="note-paywall"><div>ここから先は</div><div>0字</div><div>記事</div>
    <div>¥</div><div>${price}</div><button>購入手続きへ</button></section>
  <div>有料本文を読まない</div></article>`;
const brain = (content, price = '¥1,980') => `
  <div class="body" style="position:relative">${content}
    <div class="_purchase_info_header_fixture">ここから先は</div>
    <div class="_container_block_fixture"><span class="_price_fixture">${price}</span></div>
    <p>未読の有料内容</p></div><div class="_review_fixture">レビュー¥100</div>
    <aside><span class="_price_fixture">¥9,800</span></aside>`;
const tips = content => `<div class="content-detail">
  <div class="detail-user"><div class="purchased-btn"><span class="badge">¥1,980</span></div></div>
  <article><div class="editer-content"><section>${content}
    <section class="purchase"><h2>この続きを見るには記事の購入が必要です</h2>
      <small>残り10000文字</small></section><p>未読の有料内容</p></section></div></article>
  <aside class="price">¥35,800</aside></div>`;
async function read(site, html) {
  await page.setContent(`<style>body{font:16px sans-serif}p{margin:8px 0}</style>${html}`);
  return page.evaluate(readPublicDom, { site,
    boundary: site === 'tips' ? 'この続きを見るには記事の購入が必要です' : 'ここから先は' });
}

test('note: 本文中の購入境界と同じ言葉では本文を切らない', async () => {
  const raw = await read('note', note('<p>例文「ここから先は」で案内する。</p><p>最後の無料段落</p>'));
  assert.deepEqual(raw.blocks, ['例文「ここから先は」で案内する。', '最後の無料段落']);
  assert.equal(validateExtraction(raw).priceYen, 980);
});
test('note: ナビゲーション・レビュー・隠された内容を本文へ混ぜない', async () => {
  const raw = await read('note', note('<p>無料の説明<span style="display:none">非公開データ</span></p>'));
  assert.deepEqual(raw.blocks, ['無料の説明']);
});
test('段落内の改行を非表示の文章として誤って除外しない', async () => {
  const raw = await read('note', note('<p>ひとつ目<br>ふたつ目</p>'));
  assert.deepEqual(raw.blocks, ['ひとつ目\nふたつ目']);
  assert.equal(raw.omittedUnits, 0);
});
test('note: 本物の購入境界がないと取得を止める', async () => {
  const raw = await read('note', note('<p>ここから先はという例</p>').replace('m-paywallHeader__label', 'changed'));
  assert.equal(raw.status, 'needs_confirmation');
  assert.equal(raw.blocks, undefined);
});
test('note: 新しいページ構造でも公開本文と購入境界の表示価格を分離する', async () => {
  const raw = await read('note', modernNote('<p>読める無料の説明</p><p>最後の無料段落</p>'));
  assert.deepEqual(raw.blocks, ['読める無料の説明', '最後の無料段落']);
  assert.equal(validateExtraction(raw).priceYen, 550);
  assert.equal(JSON.stringify(raw).includes('有料本文を読まない'), false);
});
test('note: 本文直下にある表示済みのテキストノードも公開本文へ含める', async () => {
  const raw = await read('note', modernNote('画面に表示された本文直下の説明<p>最後の無料段落</p>'));
  assert.deepEqual(raw.blocks, ['画面に表示された本文直下の説明', '最後の無料段落']);
  assert.equal(validateExtraction(raw).status, 'acquired');
});
test('note: 新しいページ構造で桁区切り価格を途中で切らない', async () => {
  const raw = await read('note', modernNote('<p>公開説明</p>', '1,980'));
  assert.deepEqual(raw.priceLabels, ['¥ 1,980']);
  assert.equal(validateExtraction(raw).priceYen, 1980);
});
test('note: 新しいページ構造で購入境界が消えたら停止する', async () => {
  const html = modernNote('<p>公開説明</p>').replace('class="note-paywall"', 'class="changed"');
  const raw = await read('note', html);
  assert.equal(raw.status, 'needs_confirmation');
  assert.equal(raw.blocks, undefined);
});
test('note: 無料本文の前にあるカバー画像も未読画像として数える', async () => {
  const html = modernNote('<p>公開説明</p>').replace('<article>', '<article><figure><img width="20" height="20" '
    + 'src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"></figure>');
  const raw = await read('note', html);
  assert.equal(raw.imageCount, 1);
  assert.equal(raw.unloadedImageCount, 0);
});
test('公開画像だけを一時撮影し、境界後と非表示画像は候補へ混ぜない', async () => {
  const img = '<img width="20" height="20" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">';
  const html = modernNote(`<p>公開画像${img}${img.replace('<img ', '<img style="display:none" ')}</p>`)
    .replace('<article>', `<nav>${img}</nav><article>`)
    .replace('有料本文を読まない', `有料本文を読まない${img}`);
  const extraction = await read('note', html);
  assert.deepEqual(extraction.publicImageIndices, [1]);
  const capture = await capturePublicImage(page, { site: 'note', boundary: 'ここから先は', ordinal: 0, extraction });
  try {
    assert.equal(capture.temporary, true);
    assert.equal(capture.visuallyRead, false);
    assert.equal((await readFile(capture.path)).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  } finally { await rm(dirname(capture.path), { recursive: true, force: true }); }
});
test('Tips: 円形の公開プロフィール画像で透明な角を遮蔽と誤判定しない', async () => {
  const image = '<img class="face-icon" width="70" height="70" style="border-radius:50%" '
    + 'src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">';
  const extraction = await read('tips', tips(`<p>${image}</p>`));
  assert.equal(extraction.imageCount, 1);
  const capture = await capturePublicImage(page, { site: 'tips', boundary: 'この続きを見るには記事の購入が必要です',
    ordinal: 0, extraction });
  try { assert.equal(capture.temporary, true); }
  finally { await rm(dirname(capture.path), { recursive: true, force: true }); }
});
test('長い公開画像はスクロールして分割撮影し、固定バーを隠さず全範囲を撮る', async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="1500"><rect width="300" height="1500" fill="green"/></svg>';
  const image = `<img width="300" height="1500" src="data:image/svg+xml,${encodeURIComponent(svg)}">`;
  const overlay = '<div id="fixed-bar" style="position:fixed;bottom:0;left:0;right:0;height:100px;z-index:1000;background:red;pointer-events:none">固定バー</div>';
  const extraction = await read('note', modernNote(`<p>${image}</p>`) + '<div style="height:500px">公開の余白</div>' + overlay);
  const capture = await capturePublicImage(page, { site: 'note', boundary: 'ここから先は', ordinal: 0, extraction });
  try {
    assert.ok(capture.parts.length >= 3);
    assert.equal(capture.parts[0].offset, 0);
    for (let i = 1; i < capture.parts.length; i++)
      assert.ok(capture.parts[i].offset <= capture.parts[i-1].offset + capture.parts[i-1].height);
    const last = capture.parts.at(-1);
    assert.ok(last.offset + last.height >= 1500);
    assert.equal(await page.locator('#fixed-bar').evaluate(e => getComputedStyle(e).position), 'fixed');
    assert.equal(await page.locator('#fixed-bar').evaluate(e => getComputedStyle(e).display), 'block');
    assert.equal(capture.visuallyRead, false);
  } finally { await rm(dirname(capture.path), { recursive: true, force: true }); }
});
test('画像を覆う表示をスクロールで避けられなければ確認済みにせず拒否する', async () => {
  const image = '<img width="20" height="20" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">';
  const overlay = '<div style="position:fixed;inset:0;z-index:1000;background:red;pointer-events:none"></div>';
  const extraction = await read('note', modernNote(`<p>${image}</p>`) + overlay);
  await assert.rejects(capturePublicImage(page, { site: 'note', boundary: 'ここから先は', ordinal: 0, extraction }), /PUBLIC_IMAGE_OBSCURED/);
});
test('公開画像の遅延読込はスクロール後のloadを待ち、読み込めた画像だけ撮影する', async () => {
  const html = modernNote('<div style="height:1500px">公開の説明</div><p><img id="lazy" width="20" height="20"></p>')
    + '<div style="height:500px">公開の余白</div>';
  const extraction = await read('note', html);
  assert.equal(extraction.unloadedImageCount, 1);
  await page.evaluate(() => {
    scrollTo(0, 0);
    const image = document.querySelector('#lazy');
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      setTimeout(() => { image.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'; }, 100);
    });
    observer.observe(image);
  });
  const capture = await capturePublicImage(page, { site: 'note', boundary: 'ここから先は', ordinal: 0, extraction });
  try {
    assert.equal(capture.parts.length, 1);
    assert.equal(capture.visuallyRead, false);
    assert.equal((await readFile(capture.path)).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  } finally { await rm(dirname(capture.path), { recursive: true, force: true }); }
});
test('note: 本文の後でない購入境界を認めない', async () => {
  const html = '<article class="p-article__body"><section class="o-paywall">'
    + '<span class="m-paywallHeader__label">ここから先は</span></section>'
    + '<div class="note-common-styles__textnote-body"><p>有料かもしれない文章</p></div></article>';
  assert.equal((await read('note', html)).status, 'needs_confirmation');
});
test('note: 購入境界が複数あれば選び直さず停止する', async () => {
  const html = note('<p>説明</p>').replace('<span>¥ 980</span>',
    '<span class="m-paywallHeader__label">ここから先は</span><span>¥980</span>');
  assert.equal((await read('note', html)).status, 'needs_confirmation');
});
test('Brain: 本文の過去価格・月額・レビュー・関連記事を現在価格に使わない', async () => {
  const raw = await read('brain', brain('<div class="_line_fixture"><p>以前100円、月額500円</p></div>'));
  assert.deepEqual(raw.blocks, ['以前100円、月額500円']);
  assert.equal(validateExtraction(raw).priceYen, 1980);
});
test('Brain: 完了済みの2px空画像枠は画像候補にせず、通常画像は保持する', async () => {
  const pixel = '<img width="20" height="20" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">';
  const empty = '<img width="2" height="2" src="data:image/png;base64,">';
  const raw = await read('brain', brain(`<div class="_line_fixture"><p>${pixel}${empty}</p></div>`));
  assert.equal(raw.imageCount, 1);
  assert.equal(raw.unloadedImageCount, 0);
});
test('Brain: 未検証の本文構造に変わると停止する', async () => {
  const raw = await read('brain', brain('<div class="changed"><p>説明</p></div>'));
  assert.equal(raw.code, 'BODY_STRUCTURE_CHANGED');
});
test('Tips: 入れ子の購入欄の手前までに限定する', async () => {
  const raw = await read('tips', tips('<p>無料説明</p><p>この続きを見るには、という例文</p>'));
  assert.deepEqual(raw.blocks, ['無料説明', 'この続きを見るには、という例文']);
  assert.equal(validateExtraction(raw).priceYen, 1980);
});
test('選択禁止の本文は解除せず停止する', async () => {
  const raw = await read('tips', tips('<p>説明</p>').replace('class="editer-content"',
    'class="editer-content" style="user-select:none"'));
  assert.equal(raw.code, 'COPY_GUARD_SUSPECTED');
  assert.equal(raw.blocks, undefined);
});
test('Tips: コピー禁止を境界パネルの表示状態より先に分類する', async () => {
  const html = tips('<p>説明</p>').replace('class="editer-content"', 'class="editer-content" style="user-select:none"')
    .replace('<section class="purchase"', '<section class="purchase" style="display:none"');
  const raw = await read('tips', html);
  assert.equal(raw.code, 'COPY_GUARD_SUSPECTED');
});
test('opacity:0の文字を含む段落は読取範囲から除外する', async () => {
  const raw = await read('note', note('<p>読める説明</p><p>説明<span style="opacity:0">隠された文字</span></p>'));
  assert.deepEqual(raw.blocks, ['読める説明']);
  assert.equal(raw.omittedUnits, 1);
  assert.equal(validateExtraction(raw).status, 'partial');
});
test('文字を持たない透明な装飾ボタンでBrainの本文行を除外しない', async () => {
  const raw = await read('brain', brain('<div class="_line_fixture"><p>画面で読める説明</p>'
    + '<div class="copy-button" style="opacity:0;width:20px;height:20px"></div></div>'));
  assert.deepEqual(raw.blocks, ['画面で読める説明']);
  assert.equal(raw.omittedUnits, 0);
});
test('note: 透明で文字を持たないホバーツールバーの子要素を本文欠落と誤判定しない', async () => {
  const raw = await read('note', note('<p>読める無料本文</p><p>続きの段落'
    + '<span class="group relative" style="position:absolute;right:0;top:0;width:32px;height:32px;opacity:0">'
    + '<button aria-label="コピー" style="display:block;width:32px;height:32px">'
    + '<svg width="32" height="32"><path d="M1 1"></path></svg></button></span></p>'));
  assert.deepEqual(raw.blocks, ['読める無料本文', '続きの段落']);
  assert.equal(raw.omittedUnits, 0);
  assert.equal(validateExtraction(raw).status, 'acquired');
});
test('クリップされた段落は読取範囲から除外する', async () => {
  const raw = await read('note', note('<p>最初の説明</p><div style="height:20px;overflow:hidden">'
    + '<p style="height:60px">一部だけ表示された文章</p></div>'));
  assert.deepEqual(raw.blocks, ['最初の説明']);
  assert.equal(raw.omittedUnits, 1);
});
test('スクロールで表示できる公開段落をクリップと混同しない', async () => {
  const raw = await read('note', note('<div style="height:20px;overflow:auto"><p>最初の説明</p>'
    + '<p style="height:60px">スクロールして読める文章</p></div>'));
  assert.equal(raw.blocks.join('\n').includes('スクロールして読める文章'), true);
  assert.equal(raw.omittedUnits, 0);
});
test('Brain: フェードで覆われた段落は取り込まない', async () => {
  const raw = await read('brain', brain('<div class="_line_fixture"><p>最初の説明</p></div>'
    + '<div class="_line_fixture" style="height:80px"><p>覆われた文章</p></div>'
    + '<div class="_content_fade_overlay_fixture" style="position:absolute;top:35px;width:100%;height:50px"></div>'));
  assert.deepEqual(raw.blocks, ['最初の説明']);
  assert.equal(raw.omittedUnits, 1);
});
test('画像のaltを本文の読取結果へ代用しない', async () => {
  const raw = await read('note', note('<p>説明</p><p><img width="20" height="20" alt="画像内の重要条件" '
    + 'src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"></p>'));
  assert.deepEqual(raw.blocks, ['説明']);
  assert.equal(raw.imageCount, 1);
  assert.equal(validateExtraction(raw).imageReading, 'not_implemented');
});
test('価格不明・複数・不正表記では価格を推測しない', () => {
  for (const labels of [[], ['¥980', '¥1980'], ['¥1,98'], ['¥0'], ['月額¥500'], ['¥9007199254740992']]) {
    const result = validateExtraction({ status: 'extracted', blocks: ['説明'], priceLabels: labels });
    assert.equal(result.priceYen, null);
  }
});
test('同じ価格の重複表示はひとつの価格として扱う', () => {
  assert.equal(validateExtraction({ status: 'extracted', blocks: ['説明'],
    priceLabels: ['¥ 980', '￥980'] }).priceYen, 980);
});
test('空本文・上限超過は評価可能な取得結果にしない', () => {
  for (const blocks of [[], [''], ['a'.repeat(30_001)], Array(1001).fill('説明')]) {
    assert.equal(validateExtraction({ status: 'extracted', blocks }).status, 'needs_confirmation');
  }
});
test('通常の出力に本文・販売価格文字列を含めず、判定も実施しない', () => {
  const result = validateExtraction({ status: 'extracted', blocks: ['秘密の架空本文'], priceLabels: ['¥980'] });
  assert.equal(JSON.stringify(result).includes('秘密の架空本文'), false);
  assert.equal(result.blocks, undefined);
  assert.equal(result.priceLabels, undefined);
  assert.match(result.textSha256, /^[a-f0-9]{64}$/);
  assert.equal(result.purchaseDecision, 'not_evaluated');
});
test('固定URLからの変更・ローカル宛・IP・認証付き・書込みリクエストを拒否する', () => {
  const fixedUrl = 'https://note.com/writer/n/n123';
  for (const url of ['http://note.com/', 'https://127.0.0.1/', 'https://172.16.0.1/',
    'https://[::1]/', 'https://host.local/', 'https://user:pass@note.com/', 'https://note.com:8443/']) {
    assert.equal(requestAllowed({ url, method: 'GET', mainNavigation: false }, fixedUrl), false);
  }
  assert.equal(requestAllowed({ url: fixedUrl, method: 'POST', mainNavigation: false }, fixedUrl), false);
  assert.equal(requestAllowed({ url: fixedUrl + '?redirect=1', method: 'GET', mainNavigation: true }, fixedUrl), false);
  assert.equal(requestAllowed({ url: fixedUrl, method: 'GET', mainNavigation: true }, fixedUrl), true);
  const tipsUrl = 'https://tips.jp/u/person/a/article';
  assert.equal(requestAllowed({ url: 'https://tips.jp.net/u/person/a/article', method: 'GET', mainNavigation: true }, tipsUrl), false);
  assert.equal(requestAllowed({ url: 'https://tips.jp.net/u/person/a/article', method: 'GET', mainNavigation: true }, tipsUrl,
    ['https://tips.jp.net']), true);
  assert.equal(requestAllowed({ url: 'https://tips.jp.net/u/person/a/other', method: 'GET', mainNavigation: true }, tipsUrl,
    ['https://tips.jp.net']), false);
  assert.equal(requestAllowed({ url: 'https://evil.example/u/person/a/article', method: 'GET', mainNavigation: true }, tipsUrl,
    ['https://tips.jp.net']), false);
});
