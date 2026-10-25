import { mkdtemp, chmod, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readPublicDom } from './read-public-dom.mjs';

const signature = value => JSON.stringify([value.status, value.title, value.blocks, value.priceLabels,
  value.publicImageIndices, value.omittedUnits, value.omittedReasons, value.visualScopeUnits]);

// Capture rendered pixels only. The fade stays painted, ancestor clipping stays
// active, and the purchase header defines the lower edge. No hidden text, image
// source URLs, CSS changes, or paid endpoints are used.
export async function capturePublicScope(page, { site, boundary, extraction }) {
  const indices = extraction?.visualScopeUnits;
  const capturableReasons = new Set(['fade_overlap', 'clipped_horizontal', 'clipped_vertical']);
  if (site !== 'brain' || extraction?.status !== 'extracted' || !Array.isArray(indices) || !indices.length
    || indices.some(i => !Number.isInteger(i) || i < 0) || indices.length !== extraction.omittedUnits
    || Object.keys(extraction.omittedReasons ?? {}).some(code => !capturableReasons.has(code))) throw Error('PUBLIC_SCOPE_NOT_CAPTURABLE');
  const directory = await mkdtemp(join(tmpdir(), 'article-public-scope-')); await chmod(directory, 0o700);
  try {
    const parts = [];
    for (const index of indices) {
      const unit = page.locator('.body').locator(':scope > *').nth(index);
      const extent = await unit.evaluate(element => {
        const root = element.parentElement, stop = root?.querySelector('[class*="_purchase_info_header_"]');
        if (!root?.classList.contains('body') || !element.className.includes('_line_') || !stop) return null;
        const r = element.getBoundingClientRect(), b = root.getBoundingClientRect(), s = stop.getBoundingClientRect();
        let top = Math.max(r.top, b.top), bottom = Math.min(r.bottom, b.bottom, s.top);
        let left = Math.max(r.left, b.left), right = Math.min(r.right, b.right);
        for (let parent = element.parentElement; parent; parent = parent.parentElement) {
          const style = getComputedStyle(parent), bounds = parent.getBoundingClientRect();
          if (['hidden', 'clip'].includes(style.overflowY)) { top = Math.max(top, bounds.top); bottom = Math.min(bottom, bounds.bottom); }
          if (['hidden', 'clip'].includes(style.overflowX)) { left = Math.max(left, bounds.left); right = Math.min(right, bounds.right); }
          if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0) return null;
        }
        return { start: top - r.top, end: bottom - r.top, left: left - r.left, right: right - r.left,
          width: r.width, height: r.height, viewportHeight: innerHeight };
      });
      if (!extent || extent.end <= extent.start || extent.right <= extent.left) throw Error('PUBLIC_SCOPE_NOT_VISIBLE');
      const tile = Math.floor(Math.min(500, extent.viewportHeight - 240));
      if (tile < 40 || Math.ceil((extent.end - extent.start) / tile) > 120) throw Error('PUBLIC_SCOPE_CAPTURE_LIMIT');
      for (let offset = extent.start; offset < extent.end; offset += tile - 2) {
        const height = Math.min(tile, extent.end - offset);
        let clip;
        for (const margin of [100, 160, 40, 0]) {
          await unit.evaluate((element, { offset, margin }) => {
            window.scrollTo({ top: scrollY + element.getBoundingClientRect().top + offset - margin, behavior: 'instant' });
          }, { offset, margin });
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          const current = await page.evaluate(readPublicDom, { site, boundary });
          if (signature(current) !== signature(extraction)) throw Error('PUBLIC_SCOPE_CHANGED');
          clip = await unit.evaluate((element, { extent, offset, height }) => {
            const r = element.getBoundingClientRect(), root = element.parentElement;
            const stop = root?.querySelector('[class*="_purchase_info_header_"]');
            if (!stop || Math.abs(r.width - extent.width) > 1 || Math.abs(r.height - extent.height) > 1) return null;
            const x = Math.ceil(r.left + extent.left), y = Math.ceil(r.top + offset);
            const right = Math.floor(r.left + extent.right), bottom = Math.min(Math.floor(r.top + offset + height), Math.floor(stop.getBoundingClientRect().top));
            if (x < 0 || y < 0 || right > innerWidth || bottom > innerHeight || right <= x || bottom <= y) return null;
            for (const node of document.querySelectorAll('body *')) {
              if (node === element || node.contains(element)) continue;
              const style = getComputedStyle(node), rect = node.getBoundingClientRect();
              if (['fixed', 'sticky'].includes(style.position) && style.display !== 'none' && style.visibility === 'visible'
                && Number(style.opacity) > 0 && rect.left < right && rect.right > x && rect.top < bottom && rect.bottom > y) return null;
            }
            return { x, y, width: right - x, height: bottom - y };
          }, { extent, offset, height });
          if (clip) break;
        }
        if (!clip) throw Error('PUBLIC_SCOPE_OBSCURED');
        const path = join(directory, `scope-${String(parts.length).padStart(3, '0')}.png`);
        await page.screenshot({ path, type: 'png', fullPage: false, clip, timeout: 15_000 }); await chmod(path, 0o600);
        parts.push({ path, offset, height: clip.height });
        if (offset + height >= extent.end) break;
      }
    }
    const current = await page.evaluate(readPublicDom, { site, boundary });
    if (signature(current) !== signature(extraction)) throw Error('PUBLIC_SCOPE_CHANGED');
    return { ordinal: extraction.imageCount, kind: 'visible_public_scope', path: parts[0].path, parts, temporary: true, visuallyRead: false,
      resolvedUnits: indices.length };
  } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
}
