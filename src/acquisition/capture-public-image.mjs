import { mkdtemp, chmod, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readPublicDom } from './read-public-dom.mjs';

// 表示された無料範囲の画像だけを撮影する。画像URLの直接取得・CSS変更はしない。
export async function capturePublicImage(page, { site, boundary, ordinal, extraction }) {
  const indices = extraction?.publicImageIndices;
  if (extraction?.status !== 'extracted' || !Number.isSafeInteger(ordinal) || ordinal < 0
    || !Array.isArray(indices) || !Number.isSafeInteger(indices[ordinal]) || indices[ordinal] < 0)
    throw new Error('PUBLIC_IMAGE_NOT_CONFIRMED');
  const elementIndex = indices[ordinal];
  const locator = page.locator('img').nth(elementIndex);
  await locator.scrollIntoViewIfNeeded({ timeout: 10_000 });
  // 遅延読込の公開画像は、通常のスクロールによるloadを待ってから基準を固定する。
  const before = await locator.evaluate(img => new Promise(resolve => {
    const snapshot = () => ({ src: img.currentSrc || img.src, loaded: img.complete && img.naturalWidth > 0 });
    if (snapshot().loaded) return resolve(snapshot());
    const finish = () => {
      clearTimeout(timer);
      img.removeEventListener('load', finish);
      img.removeEventListener('error', finish);
      resolve(snapshot());
    };
    const timer = setTimeout(finish, 15_000);
    img.addEventListener('load', finish, { once: true });
    img.addEventListener('error', finish, { once: true });
  }));
  if (!before.loaded) throw new Error('PUBLIC_IMAGE_NOT_LOADED');
  const current = await page.evaluate(readPublicDom, { site, boundary });
  const after = await locator.evaluate(img => ({ src: img.currentSrc || img.src,
    loaded: img.complete && img.naturalWidth > 0 }));
  if (current.status !== 'extracted' || current.publicImageIndices?.[ordinal] !== elementIndex
    || after.src !== before.src || !after.loaded) throw new Error('PUBLIC_IMAGE_CHANGED');
  const directory = await mkdtemp(join(tmpdir(), 'article-public-image-'));
  try {
    await chmod(directory, 0o700);
    const dimensions = await locator.evaluate(img => {
      const rect = img.getBoundingClientRect();
      return { width: rect.width, height: rect.height, viewportHeight: innerHeight };
    });
    const tileHeight = Math.floor(Math.min(500, dimensions.viewportHeight - 240));
    if (tileHeight < 40 || dimensions.width <= 0 || dimensions.height <= 0
      || Math.ceil(dimensions.height / (tileHeight - 2)) > 120) throw new Error('PUBLIC_IMAGE_CAPTURE_LIMIT');
    const parts = [];
    for (let offset = 0; offset < dimensions.height; offset += tileHeight - 2) {
      const height = Math.min(tileHeight, dimensions.height - offset);
      let clip;
      // ページ下端のスクロール制限も考慮する。固定バーを隠すCSS変更はしない。
      for (const margin of [100, 160, 40, 0]) {
        await locator.evaluate((img, { offset, margin }) => {
          const rect = img.getBoundingClientRect();
          window.scrollTo({ top: scrollY + rect.top + offset - margin, behavior: 'instant' });
        }, { offset, margin });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const scope = await page.evaluate(readPublicDom, { site, boundary });
        if (scope.status !== 'extracted' || scope.publicImageIndices?.[ordinal] !== elementIndex)
          throw new Error('PUBLIC_IMAGE_CHANGED');
        clip = await locator.evaluate((img, { offset, height, source, dimensions }) => {
          const r = img.getBoundingClientRect();
          if ((img.currentSrc || img.src) !== source || !img.complete || !img.naturalWidth
            || Math.abs(r.width - dimensions.width) > 1 || Math.abs(r.height - dimensions.height) > 1)
            return { changed: true };
          const x = Math.ceil(r.left), y = Math.ceil(r.top + offset);
          const width = Math.floor(r.right) - x, bottom = Math.floor(r.top + offset + height);
          if (x < 0 || y < 0 || width <= 0 || bottom > innerHeight || x + width > innerWidth) return null;
          const area = { x, y, width, height: bottom - y };
          if (area.height <= 0) return null;
          for (const element of document.querySelectorAll('body *')) {
            if (element === img || element.contains(img)) continue;
            const style = getComputedStyle(element);
            if (!['fixed', 'sticky'].includes(style.position) || style.display === 'none'
              || style.visibility !== 'visible' || Number(style.opacity) === 0) continue;
            const overlay = element.getBoundingClientRect();
            if (overlay.width > 0 && overlay.height > 0 && overlay.left < x + width
              && overlay.right > x && overlay.top < bottom && overlay.bottom > y) return null;
          }
          // 固定購入バー等が重なったストリップは、撮影前に拒否する。
          const imageRect = img.getBoundingClientRect();
          const imageLeft = Math.ceil(imageRect.left), imageRight = Math.floor(imageRect.right);
          const imageTop = Math.ceil(imageRect.top), imageBottom = Math.floor(imageRect.bottom);
          const style = getComputedStyle(img);
          const radius = value => {
            const parts = value.split(/\s+/);
            const length = (token, size) => token.endsWith('%') ? size * Number.parseFloat(token) / 100 : Number.parseFloat(token);
            return [length(parts[0], imageRect.width), length(parts[1] ?? parts[0], imageRect.height)];
          };
          const radii = [radius(style.borderTopLeftRadius), radius(style.borderTopRightRadius),
            radius(style.borderBottomRightRadius), radius(style.borderBottomLeftRadius)];
          const insideCorner = (px, py, left, top, [rx, ry]) => {
            const cx = left ? imageLeft + rx : imageRight - rx;
            const cy = top ? imageTop + ry : imageBottom - ry;
            if (rx <= 0 || ry <= 0 || (left ? px >= cx : px <= cx) || (top ? py >= cy : py <= cy)) return true;
            const dx = (px - cx) / rx, dy = (py - cy) / ry;
            return dx * dx + dy * dy <= 1;
          };
          for (let dy = 1; dy < area.height; dy += 12) for (const fraction of [0.02, 0.25, 0.5, 0.75, 0.98]) {
            const px = x + width * fraction, py = y + dy;
            // border-radius の透明な角は画像画素ではない。円形アバターの角で
            // elementFromPoint が背面を返すことを、遮蔽として誤検出しない。
            const painted = insideCorner(px, py, true, true, radii[0])
              && insideCorner(px, py, false, true, radii[1])
              && insideCorner(px, py, false, false, radii[2])
              && insideCorner(px, py, true, false, radii[3]);
            if (!painted) continue;
            const element = document.elementFromPoint(px, py);
            // Tips places a visible YouTube play icon over its public poster.
            // Keep the normal rendered screenshot, while allowing only that
            // known sibling overlay inside the same YouTube thumbnail.
            const youtubePlay = element?.tagName === 'IMG' && element.classList.contains('youtube-play')
              && element.parentElement === img.parentElement && img.parentElement.classList.contains('youtube');
            const brainPlay = element?.closest?.('button[class*="_playButton_"]');
            const brainVideoPlay = brainPlay?.parentElement === img.parentElement
              && [...brainPlay.classList].some(name => name.startsWith('_playButton_'))
              && [...img.parentElement.classList].some(name => name.startsWith('_container_'));
            if (element !== img && !youtubePlay && !brainVideoPlay) return null;
          }
          return area;
        }, { offset, height, source: before.src, dimensions });
        if (clip?.changed) throw new Error('PUBLIC_IMAGE_CHANGED');
        if (clip) break;
      }
      if (!clip) throw new Error('PUBLIC_IMAGE_OBSCURED');
      const path = join(directory, `image-${String(parts.length).padStart(3, '0')}.png`);
      await page.screenshot({ path, type: 'png', fullPage: false, clip, timeout: 15_000 });
      await chmod(path, 0o600);
      parts.push({ path, offset, height: clip.height });
      if (offset + height >= dimensions.height) break;
    }
    return { ordinal, path: parts[0].path, parts, temporary: true, visuallyRead: false };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
