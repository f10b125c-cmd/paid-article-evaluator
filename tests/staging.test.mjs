import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, stat, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { stagePublicCandidate, stagingRootFor } from '../src/acquisition/stage-public-candidate.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1kAAAAASUVORK5CYII=', 'base64');
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'stage-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function reader({ site, url, temporaryDirectory }) {
  const directory = join(temporaryDirectory, 'article-public-image-test');
  await mkdir(directory);
  const parts = [];
  for (const index of [0, 1]) {
    const path = join(directory, `${index}.png`);
    await writeFile(path, png);
    parts.push({ path, offset: index * 100, height: 100 });
  }
  return { status: 'extracted', site, url, resolvedUrl: url, observedAt: '2026-10-17T00:00:00Z',
    title: '無料部分の検証', blocks: ['無料本文のみ'], priceLabels: ['¥500'], imageCount: 1,
    imageCaptures: [{ ordinal: 0, parts, visuallyRead: false }], coverage: 'scoped_visible_text',
    omittedUnits: 0, omittedReasons: {}, evidence: { boundary: 'purchase', body: 'public' } };
}

test('手動stageの既定先はP3 stagingから分離される', async t => {
  const cwd = await fixture(t);
  assert.equal(stagingRootFor({ cwd }), join(cwd, '.codex-runtime', 'manual-staging'));
  assert.equal(stagingRootFor({ cwd, pipeline: true }), join(cwd, '.codex-runtime', 'staging'));
  assert.notEqual(stagingRootFor({ cwd }), stagingRootFor({ cwd, pipeline: true }));
  const result = await stagePublicCandidate({ site: 'brain', url: 'https://brain-market.com/u/test/a/manual', cwd, reader });
  assert.equal(result.status, 'staged');
  assert.ok((await readdir(join(cwd, '.codex-runtime', 'manual-staging'))).length === 1);
  assert.deepEqual(await readdir(join(cwd, '.codex-runtime', 'staging')).catch(() => []), []);
});

test('年齢確認の許可URLはP3の一致したURLだけに適用し、手動stageへ伝えない', async t => {
  const cwd = await fixture(t), target = 'https://tips.jp/u/test/a/age-gated';
  const policyPath = join(cwd, '.codex-runtime/pipeline/age-confirmation-allowlist.json');
  await mkdir(dirname(policyPath), { recursive: true });
  await writeFile(policyPath, JSON.stringify({ urls: [target] }), { mode: 0o600 });
  const seen = [];
  const spy = async options => { seen.push(options.allowAgeConfirmation); return reader(options); };
  await stagePublicCandidate({ site: 'tips', url: target, cwd,
    root: stagingRootFor({ cwd, pipeline: true }), reader: spy });
  await stagePublicCandidate({ site: 'tips', url: target + '-other', cwd,
    root: stagingRootFor({ cwd, pipeline: true }), reader: spy });
  await stagePublicCandidate({ site: 'tips', url: target, cwd, reader: spy });
  assert.deepEqual(seen, [true, false, false]);
});

test('3媒体の本文JSONと分割PNGを保存し、移送用の一時ファイルを残さない', async t => {
  const root = await fixture(t);
  for (const [site, host] of [['brain', 'brain-market.com'], ['note', 'note.com'], ['tips', 'tips.jp']]) {
    const result = await stagePublicCandidate({ site, url: `https://${host}/article`, root, reader });
    assert.equal(result.status, 'staged');
    assert.equal(result.capturedImageCount, 1);
    assert.equal(result.partCount, 2);
    const article = JSON.parse(await readFile(result.path));
    assert.deepEqual(article.blocks, ['無料本文のみ']);
    assert.equal(article.boundaryConfirmed, true);
    assert.equal(article.images[0].visuallyRead, false);
    assert.deepEqual((await readdir(dirname(result.path))).sort(), ['article.json', 'image-000-000.png', 'image-000-001.png']);
    for (const part of article.images[0].parts) assert.deepEqual(await readFile(join(dirname(result.path), part.file)), png);
    assert.equal((await stat(result.path)).mode & 0o777, 0o600);
  }
  assert.equal((await readdir(root)).length, 3);
});

test('再実行で境界未確認になったら古い成功JSONとPNGを残さず理由JSONだけを保存する', async t => {
  const root = await fixture(t);
  const options = { site: 'note', url: 'https://note.com/test/n/article', root };
  const first = await stagePublicCandidate({ ...options, reader });
  const failed = await stagePublicCandidate({ ...options, reader: async () => ({
    status: 'needs_confirmation', code: 'BODY_OR_BOUNDARY_UNCONFIRMED', stage: 'scope_validation' }) });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.reason.code, 'BODY_OR_BOUNDARY_UNCONFIRMED');
  assert.deepEqual(await readdir(dirname(first.path)), ['failure.json']);
  assert.equal((await readFile(failed.path, 'utf8')).includes('無料本文のみ'), false);
  const restored = await stagePublicCandidate({ ...options, reader });
  assert.equal(restored.status, 'staged');
  assert.equal((await readdir(dirname(restored.path))).includes('failure.json'), false);
  assert.deepEqual(await readdir(root), [restored.articleId]);
});

test('撮影できなかった画像は理由付き未確認とし、成功した画像と区別する', async t => {
  const root = await fixture(t);
  const result = await stagePublicCandidate({ site: 'tips', url: 'https://tips.jp/u/test/a/article', root,
    reader: async options => {
      const article = await reader(options);
      article.imageCount = 2;
      article.imageCaptures.push({ ordinal: 1, status: 'unavailable', code: 'PUBLIC_IMAGE_OBSCURED', stage: 'image_capture' });
      return article;
    } });
  assert.equal(result.imageCount, 2);
  assert.equal(result.capturedImageCount, 1);
  assert.equal(result.unavailableImageCount, 1);
  const article = JSON.parse(await readFile(result.path));
  assert.deepEqual(article.images[1], { ordinal: 1, captureStatus: 'unavailable',
    reason: { code: 'PUBLIC_IMAGE_OBSCURED', stage: 'image_capture' }, visuallyRead: false });
});

test('撮影領域外のファイルを取り込まず、指定外の一時ファイルも削除しない', async t => {
  const root = await fixture(t);
  const unrelated = join(root, 'other.png');
  await writeFile(unrelated, png);
  const result = await stagePublicCandidate({ site: 'brain', url: 'https://brain-market.com/u/test/a/article', root,
    reader: async options => {
      const article = await reader(options);
      article.imageCaptures[0].parts[0].path = unrelated;
      return article;
    } });
  assert.equal(result.status, 'failed');
  assert.equal(result.reason.code, 'IMAGE_OUTSIDE_CAPTURE_DIRECTORY');
  assert.deepEqual(await readFile(unrelated), png);
  assert.deepEqual(await readdir(dirname(result.path)), ['failure.json']);
});

test('同一記事の並行stageを拒否し、完了後にロックを解放する', async t => {
  const root = await fixture(t);
  const options = { site: 'note', url: 'https://note.com/test/n/article', root };
  let entered, release;
  const ready = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const first = stagePublicCandidate({ ...options, reader: async args => {
    entered(); await gate; return reader(args);
  } });
  await ready;
  await assert.rejects(stagePublicCandidate({ ...options, reader }), { code: 'STAGE_BUSY' });
  release();
  const result = await first;
  assert.deepEqual(await readdir(root), [result.articleId]);
});

test('reader失敗・上限超過でも一時PNGを除去し、本文を含まない理由JSONを保存する', async t => {
  const root = await fixture(t);
  const result = await stagePublicCandidate({ site: 'note', url: 'https://note.com/test/n/article', root,
    reader: async options => {
      await reader(options);
      throw Object.assign(new Error('本文などの内部メッセージ'), { code: 'TIMEOUT', stage: 'boundary_wait' });
    } });
  assert.equal(result.status, 'failed');
  assert.equal(result.reason.code, 'TIMEOUT'); assert.equal(result.reason.stage, 'boundary_wait');
  assert.deepEqual(await readdir(dirname(result.path)), ['failure.json']);
  assert.equal((await readFile(result.path, 'utf8')).includes('内部メッセージ'), false);
  assert.deepEqual(await readdir(root), [result.articleId]);
});

test('同じ記事の追跡クエリを除き、読取りURLとstageのIDを揃える', async t => {
  const root = await fixture(t), url = 'https://note.com/test/n/article';
  const first = await stagePublicCandidate({ site: 'note', url, root, reader });
  let readUrl;
  const second = await stagePublicCandidate({ site: 'note', url: url + '?utm_source=trial', root,
    reader: async options => { readUrl = options.url; return reader(options); } });
  assert.equal(readUrl, url); assert.equal(first.articleId, second.articleId);
  assert.equal(JSON.parse(await readFile(second.path)).url, url);
  assert.deepEqual(await readdir(root), [first.articleId]);
});

test('テキストがない公開画像だけの記事もPNGが確認できればstageできる',async t=>{
 const root=await fixture(t);
 const result=await stagePublicCandidate({site:'brain',url:'https://brain-market.com/u/test/a/image-only',root,reader:async options=>({...await reader(options),blocks:[]})});
 assert.equal(result.status,'staged');assert.equal(result.partCount,2);
 const empty=await stagePublicCandidate({site:'brain',url:'https://brain-market.com/u/test/a/empty',root,reader:async options=>({...await reader(options),blocks:[],imageCount:0,imageCaptures:[]})});
 assert.equal(empty.reason.code,'PUBLIC_CONTENT_EMPTY');
});
