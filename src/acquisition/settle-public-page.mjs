import { readPublicDom } from './read-public-dom.mjs';

export const publicSignature = value => JSON.stringify([value.title, value.blocks, value.priceLabels,
  value.publicImageIndices, value.omittedUnits, value.omittedReasons, value.coverage]);

// Wait for the normal page to finish rendering. No CSS changes, hidden text, or
// direct image downloads. A changed purchase boundary must be confirmed again.
export async function settlePublicPage(page, { site, boundary, timeoutMs = 25_000, stableMs = 1200,
  clock = Date.now, pause = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const deadline = clock() + timeoutMs;
  let previous, since = clock();
  while (clock() < deadline) {
    const current = await page.evaluate(readPublicDom, { site, boundary });
    if (current.code === 'COPY_GUARD_SUSPECTED' || current.code === 'SITE_TEMPORARILY_UNAVAILABLE')
      throw new Error(current.code);
    const signature = current.status === 'extracted' ? publicSignature(current) : null;
    if (!signature || signature !== previous) { previous = signature; since = clock(); }
    else if (clock() - since >= stableMs) return current;
    await pause(200);
  }
  throw new Error('BODY_OR_BOUNDARY_UNCONFIRMED');
}

// Trigger lazy rendering by scrolling only the already-confirmed public region.
// The purchase heading is measured again on every step; nothing below it is read.
export async function warmPublicPage(page, { site, boundary, maxSteps = 120 } = {}) {
  for (let index = 0; index < maxSteps; index++) {
    const scope = await page.evaluate(readPublicDom, { site, boundary });
    if (scope.status !== 'extracted') throw new Error(scope.code);
    const done = await page.evaluate(({ site, index }) => {
      const selector = site === 'brain' ? '[class*="_purchase_info_header_"]'
        : site === 'note' ? '.note-paywall, .o-paywall .m-paywallHeader__label' : 'article .editer-content section.purchase h2';
      const visible = [...document.querySelectorAll(selector)].filter(e => {
        const r = e.getBoundingClientRect(), s = getComputedStyle(e);
        return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility === 'visible';
      });
      if (visible.length !== 1) throw new Error('BODY_OR_BOUNDARY_UNCONFIRMED');
      const limit = scrollY + visible[0].getBoundingClientRect().top;
      const target = Math.min(index * Math.max(100, innerHeight - 160), Math.max(0, limit - innerHeight + 100));
      window.scrollTo({ top: target, behavior: 'instant' });
      return target + innerHeight >= limit;
    }, { site, index });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    if (done) return;
  }
  throw new Error('PUBLIC_RENDER_LIMIT');
}
