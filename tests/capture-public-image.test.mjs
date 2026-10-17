import test from 'node:test';
import assert from 'node:assert/strict';
import { capturePublicImage } from '../src/acquisition/capture-public-image.mjs';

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
