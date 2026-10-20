import test from 'node:test';
import assert from 'node:assert/strict';
import { settlePublicPage } from '../src/acquisition/settle-public-page.mjs';
import { loadPlaywright } from '../scripts/load-playwright.mjs';
import { readPublicDom } from '../src/acquisition/read-public-dom.mjs';
import { warmPublicPage } from '../src/acquisition/settle-public-page.mjs';

const extracted = blocks => ({status:'extracted',title:'架空記事',blocks,priceLabels:['¥500'],publicImageIndices:[],omittedUnits:0,omittedReasons:{},coverage:'scoped_visible_text'});
test('再描画で消えた本文は、再び境界を確認して安定するまで返さない', async () => {
  let time = 0, calls = 0;
  const states = [extracted(['描画前']), {status:'needs_confirmation',code:'BODY_OR_BOUNDARY_UNCONFIRMED'}, extracted(['描画後'])];
  const result = await settlePublicPage({evaluate:async()=>states[Math.min(calls++,2)]}, {
    site:'note',boundary:'ここから先は',clock:()=>time,pause:async ms=>{time+=ms},stableMs:600});
  assert.deepEqual(result.blocks,['描画後']); assert.ok(calls >= 6);
});
test('サイト障害・コピー制限を待ち時間で覆い隠さない', async () => {
  for(const code of ['SITE_TEMPORARILY_UNAVAILABLE','COPY_GUARD_SUSPECTED'])
    await assert.rejects(settlePublicPage({evaluate:async()=>({status:'needs_confirmation',code})},{site:'note'}),new RegExp(code));
});
test('購入境界が安定して確認できなければ期限で停止する', async () => {
  let time=0;
  await assert.rejects(settlePublicPage({evaluate:async()=>({status:'needs_confirmation'})},{clock:()=>time,pause:async ms=>{time+=ms},timeoutMs:600}),/BODY_OR_BOUNDARY_UNCONFIRMED/);
});
test('120スクロールを超える長い公開記事も購入境界まで撮影準備する', async () => {
 let scrolls=0;
 const page={evaluate:async(fn,arg)=>{
   if(fn===readPublicDom)return extracted(['公開範囲']);
   if(String(fn).includes('requestAnimationFrame'))return undefined;
   scrolls++;return arg.index>=149;
 }};
 await warmPublicPage(page,{site:'brain',boundary:'購入境界'});
 assert.equal(scrolls,150);
});
test('Tipsの通常スクロールで遅延画像を表示し、購入境界後を採用しない',async t=>{
  const browser=await loadPlaywright().chromium.launch({headless:true});t.after(()=>browser.close());const page=await browser.newPage();
  const boundary='この続きを見るには記事の購入が必要です';
  await page.setContent(`<article><div class="editer-content"><section><p>無料説明</p><div style="height:1400px"></div><p><img id="lazy" width="30" height="30"></p><section class="purchase"><h2>${boundary}</h2></section><p>未読の有料部分</p></section></div></article>`);
  await page.evaluate(()=>{const image=document.querySelector('#lazy');const observer=new IntersectionObserver(entries=>{if(entries.some(e=>e.isIntersecting)){image.src='data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';observer.disconnect();}});observer.observe(image)});
  await warmPublicPage(page,{site:'tips',boundary});
  const result=await settlePublicPage(page,{site:'tips',boundary,stableMs:200});
  assert.equal(result.unloadedImageCount,0);assert.equal(result.imageCount,1);
  assert.equal(JSON.stringify(result).includes('未読の有料部分'),false);
});
test('noteの実際の障害案内を本文未確認と区別する',async t=>{
 const browser=await loadPlaywright().chromium.launch({headless:true});t.after(()=>browser.close());const page=await browser.newPage();
 await page.setContent('<h1>申し訳ありません、ただ今障害が発生しております。</h1>');
 assert.equal((await page.evaluate(readPublicDom,{site:'note',boundary:'ここから先は'})).code,'SITE_TEMPORARILY_UNAVAILABLE');
});
