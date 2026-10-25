import { mkdtemp, chmod, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { readPublicDom } from './read-public-dom.mjs';

const signature = value => JSON.stringify([value.status, value.title, value.blocks, value.priceLabels,
  value.publicImageIndices, value.omittedUnits, value.omittedReasons, value.visualScopeUnits]);
const clippingReasons = new Set(['clipped_horizontal', 'clipped_vertical']);
const brainReasons = new Set([...clippingReasons, 'fade_overlap']);

// Capture only pixels inside the selected free-body unit, its clipping ancestors,
// the article root and the verified purchase boundary. No DOM/CSS is changed.
async function scopeGeometry(page, { site, boundary, index, extent, offset = 0, height = 0 }) {
  return page.evaluate(({ site, boundary, index, extent, offset, height }) => {
    const visible = element => {
      if (!(element instanceof HTMLElement)) return false;
      const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility === 'visible' && Number(style.opacity) > 0;
    };
    const only = list => list.length === 1 ? list[0] : null;
    let root, stop;
    if (site === 'brain') {
      stop = only([...document.querySelectorAll('[class*="_purchase_info_header_"]')].filter(visible));
      root = stop?.parentElement;
      if (!root?.classList.contains('body') || !stop.innerText.trim().startsWith(boundary)) return null;
    } else if (site === 'note') {
      root = only([...document.querySelectorAll('.note-common-styles__textnote-body')].filter(visible));
      const legacy = root?.closest('.p-article__body'), article = legacy ?? root?.closest('article');
      const boundaryElement = legacy
        ? only([...(article?.querySelectorAll('.o-paywall .m-paywallHeader__label') ?? [])].filter(visible))
        : only([...(article?.querySelectorAll('.note-paywall') ?? [])].filter(visible));
      stop = boundaryElement;
      if (!root || !stop || !article?.contains(stop) || !stop.innerText.trim().startsWith(boundary)
        || root.contains(stop) || !(root.compareDocumentPosition(stop) & Node.DOCUMENT_POSITION_FOLLOWING)) return null;
    } else if (site === 'tips') {
      root = only([...document.querySelectorAll('article .editer-content')].filter(visible));
      const label = root && only([...root.querySelectorAll('section.purchase h2')].filter(visible));
      if (!root || !label || label.innerText.trim() !== boundary) return null;
      stop = label.closest('section.purchase');
    } else return null;
    const units = [];
    const before = parent => {
      for (const child of parent.childNodes) {
        if (child === stop) break;
        if (child instanceof HTMLElement) {
          if (child.contains(stop)) { before(child); break; }
          units.push(child);
        }
      }
    };
    before(root);
    const element = units[index];
    if (!element || !visible(root) || !visible(stop)) return null;
    const rect = element.getBoundingClientRect();
    if (!extent) {
      let top = rect.top, bottom = rect.bottom, left = rect.left, right = rect.right;
      for (let current = element.parentElement; current; current = current.parentElement) {
        const style = getComputedStyle(current), bounds = current.getBoundingClientRect();
        if (['auto', 'scroll', 'hidden', 'clip'].includes(style.overflowY)) { top = Math.max(top, bounds.top); bottom = Math.min(bottom, bounds.bottom); }
        if (['auto', 'scroll', 'hidden', 'clip'].includes(style.overflowX)) { left = Math.max(left, bounds.left); right = Math.min(right, bounds.right); }
      }
      bottom = Math.min(bottom, stop.getBoundingClientRect().top);
      if (bottom <= top || right <= left) return null;
      return { start: top - rect.top, end: bottom - rect.top, left: left - rect.left, right: right - rect.left,
        width: rect.width, height: rect.height, viewportHeight: innerHeight };
    }
    if (Math.abs(rect.width - extent.width) > 1 || Math.abs(rect.height - extent.height) > 1) return null;
    const x = Math.ceil(rect.left + extent.left), y = Math.ceil(rect.top + offset);
    const right = Math.floor(rect.left + extent.right);
    const bottom = Math.min(Math.floor(rect.top + offset + height), Math.floor(stop.getBoundingClientRect().top));
    if (x < 0 || y < 0 || right > innerWidth || bottom > innerHeight || right <= x || bottom <= y) return null;
    for (const node of document.querySelectorAll('body *')) {
      if (node === element || node.contains(element) || element.contains(node)) continue;
      const style = getComputedStyle(node), r = node.getBoundingClientRect();
      if (['fixed', 'sticky'].includes(style.position) && style.display !== 'none' && style.visibility === 'visible'
        && Number(style.opacity) > 0 && r.left < right && r.right > x && r.top < bottom && r.bottom > y) return null;
    }
    return { x, y, width: right - x, height: bottom - y };
  }, { site, boundary, index, extent, offset, height });
}

export async function capturePublicScope(page, { site, boundary, extraction }) {
  const indices = extraction?.visualScopeUnits;
  const allowed = site === 'brain' ? brainReasons : clippingReasons;
  if (!['brain', 'note', 'tips'].includes(site) || extraction?.status !== 'extracted'
    || !Array.isArray(indices) || !indices.length || indices.some(i => !Number.isInteger(i) || i < 0)
    || indices.length !== extraction.omittedUnits
    || Object.keys(extraction.omittedReasons ?? {}).some(code => !allowed.has(code))) throw Error('PUBLIC_SCOPE_NOT_CAPTURABLE');
  const directory = await mkdtemp(join(tmpdir(), 'article-public-scope-')); await chmod(directory, 0o700);
  try {
    const parts = [];
    for (const index of indices) {
      const extent = await scopeGeometry(page, { site, boundary, index });
      if (!extent || extent.end <= extent.start || extent.right <= extent.left) throw Error('PUBLIC_SCOPE_NOT_VISIBLE');
      const tile = Math.floor(Math.min(500, extent.viewportHeight - 240));
      if (tile < 40 || Math.ceil((extent.end - extent.start) / tile) > 120) throw Error('PUBLIC_SCOPE_CAPTURE_LIMIT');
      for (let offset = extent.start; offset < extent.end; offset += tile - 2) {
        const height = Math.min(tile, extent.end - offset);
        let clip;
        for (const margin of [100, 160, 40, 0]) {
          await page.evaluate(({ site, boundary, index, offset, margin }) => {
            const visible = element => element instanceof HTMLElement && element.getBoundingClientRect().width > 0
              && element.getBoundingClientRect().height > 0 && getComputedStyle(element).display !== 'none'
              && getComputedStyle(element).visibility === 'visible';
            let root, stop;
            if (site === 'brain') { stop = [...document.querySelectorAll('[class*="_purchase_info_header_"]')].find(visible); root = stop?.parentElement; }
            else if (site === 'note') { root = [...document.querySelectorAll('.note-common-styles__textnote-body')].find(visible); const a=root?.closest('.p-article__body')??root?.closest('article'); stop=a?.querySelector('.o-paywall .m-paywallHeader__label')??a?.querySelector('.note-paywall'); }
            else { root=[...document.querySelectorAll('article .editer-content')].find(visible); const h=root?.querySelector('section.purchase h2'); stop=h?.closest('section.purchase'); }
            const units=[]; const before=p=>{for(const c of p.childNodes){if(c===stop)break;if(c instanceof HTMLElement){if(c.contains(stop)){before(c);break;}units.push(c);}}};if(root&&stop)before(root);
            const element=units[index]; if(!element) return;
            window.scrollTo({ top: scrollY + element.getBoundingClientRect().top + offset - margin, behavior: 'instant' });
          }, { site, boundary, index, offset, margin });
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          const current = await page.evaluate(readPublicDom, { site, boundary });
          if (signature(current) !== signature(extraction)) throw Error('PUBLIC_SCOPE_CHANGED');
          clip = await scopeGeometry(page, { site, boundary, index, extent, offset, height });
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
    return { ordinal: extraction.imageCount, kind: 'visible_public_scope', site, path: parts[0].path, parts, temporary: true,
      visuallyRead: false, resolvedUnits: indices.length };
  } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
}
