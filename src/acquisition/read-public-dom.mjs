// page.evaluateへ渡す関数。描画された公開本文と購入欄だけを使う。
// サイト変更時は推測でbody全体へフォールバックせず停止する。
export function readPublicDom({ site, boundary }) {
  const fail = code => ({ status: 'needs_confirmation', code });
  const visible = element => {
    if (!(element instanceof HTMLElement)) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility === 'visible'
      && style.display !== 'none' && Number(style.opacity) > 0;
  };
  if (site === 'note' && [...document.querySelectorAll('h1,h2,h3,p')].some(element => visible(element)
    && element.innerText.trim() === '申し訳ありません、ただ今障害が発生しております。'))
    return fail('SITE_TEMPORARILY_UNAVAILABLE');
  const allVisible = (root, selector) => [...root.querySelectorAll(selector)].filter(visible);
  const only = elements => elements.length === 1 ? elements[0] : null;
  // 選択禁止を解除したり、コピー禁止ハンドラを変更したりしない。
  const selectionBlocked = element => {
    for (let current = element; current; current = current.parentElement) {
      const style = getComputedStyle(current);
      if (style.userSelect === 'none' || style.webkitUserSelect === 'none') return true;
    }
    return false;
  };
  let root, stop, priceZone, priceSelector, boundarySelector, bodySelector;
  if (site === 'brain') {
    boundarySelector = '[class*="_purchase_info_header_"]';
    stop = only(allVisible(document, boundarySelector));
    root = stop?.parentElement;
    if (!root?.classList.contains('body')) return fail('BODY_OR_BOUNDARY_UNCONFIRMED');
    bodySelector = '.body > [class*="_line_"] (購入見出しより前)';
    priceZone = stop.nextElementSibling;
    if (!priceZone?.className.includes('_container_block_')) return fail('PRICE_ZONE_UNCONFIRMED');
    priceSelector = 'span[class*="_price_"]';
  } else if (site === 'note') {
    bodySelector = '.note-common-styles__textnote-body';
    root = only(allVisible(document, '.note-common-styles__textnote-body'));
    const legacyArticle = root?.closest('.p-article__body');
    const article = legacyArticle ?? root?.closest('article');
    boundarySelector = legacyArticle ? '.o-paywall .m-paywallHeader__label' : '.note-paywall';
    stop = article && only(allVisible(article, boundarySelector));
    if (!stop || !root || root.contains(stop)
      || !(root.compareDocumentPosition(stop) & Node.DOCUMENT_POSITION_FOLLOWING)) {
      return fail('BODY_OR_BOUNDARY_UNCONFIRMED');
    }
    priceZone = legacyArticle ? stop.closest('.o-paywall') : stop;
    priceSelector = legacyArticle ? 'span' : 'visible purchase-boundary text';
  } else if (site === 'tips') {
    bodySelector = 'article .editer-content';
    root = only(allVisible(document, bodySelector));
    if (root && selectionBlocked(root)) return fail('COPY_GUARD_SUSPECTED');
    boundarySelector = 'section.purchase h2';
    const label = root && only(allVisible(root, boundarySelector));
    if (!label || label.innerText.trim() !== boundary) return fail('BODY_OR_BOUNDARY_UNCONFIRMED');
    stop = label.closest('section.purchase');
    priceZone = only(allVisible(document, '.content-detail .detail-user'));
    priceSelector = '.purchased-btn .badge';
  } else return fail('UNSUPPORTED_SITE');

  // 購入見出しの親パネルが非表示でも、本文のコピー禁止は先に分類する。
  if (root && visible(root) && selectionBlocked(root)) return fail('COPY_GUARD_SUSPECTED');
  if (!root || !stop || !visible(root) || !visible(stop)
    || (site !== 'tips' && !stop.innerText.trim().startsWith(boundary))) {
    return fail('BODY_OR_BOUNDARY_UNCONFIRMED');
  }

  // 購入境界までの兄弟だけを集める。普通の段落にある同じ言葉では切らない。
  const units = [];
  let unusualText = false;
  const before = parent => {
    for (const child of parent.childNodes) {
      if (child === stop) break;
      if (child instanceof HTMLElement) {
        if (child.contains(stop)) { before(child); break; }
        units.push(child);
      } else if (child.nodeType === Node.TEXT_NODE && child.nodeValue.trim()) {
        if (site === 'note') {
          const range = document.createRange();
          range.selectNode(child);
          const rendered = [...range.getClientRects()].some(rect => rect.width > 0 && rect.height > 0);
          if (rendered && visible(child.parentElement) && !selectionBlocked(child.parentElement))
            units.push({ noteText: child.nodeValue });
          else unusualText = true;
        } else unusualText = true; // Brain/Tips の未知の裸テキスト構造は拡大しない。
      }
    }
  };
  before(root);
  if (unusualText || (site === 'brain'
    && units.some(unit => !unit.className.includes('_line_')
      && !unit.className.includes('_content_fade_overlay_')))) return fail('BODY_STRUCTURE_CHANGED');

  const overlays = allVisible(root, '[class*="_content_fade_overlay_"]');
  const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  const displayProblem = element => {
    if (!visible(element)) return 'not_visible';
    const rect = element.getBoundingClientRect();
    if (overlays.some(overlay => overlay !== element && overlaps(rect, overlay.getBoundingClientRect()))) return 'fade_overlap';
    let scrollableX = false, scrollableY = false;
    for (let current = element.parentElement; current; current = current.parentElement) {
      if (!visible(current)) return 'ancestor_not_visible';
      const style = getComputedStyle(current);
      const bounds = current.getBoundingClientRect();
      // スクロールで表示できる公開本文と、非表示に切り落とされた文字を区別する。
      if (['auto', 'scroll'].includes(style.overflowY)) scrollableY = true;
      if (['auto', 'scroll'].includes(style.overflowX)) scrollableX = true;
      if (!scrollableY && ['hidden', 'clip'].includes(style.overflowY)
        && (rect.top < bounds.top - 2 || rect.bottom > bounds.bottom + 2)) return 'clipped_vertical';
      if (!scrollableX && ['hidden', 'clip'].includes(style.overflowX)
        && (rect.left < bounds.left - 2 || rect.right > bounds.right + 2)) return 'clipped_horizontal';
    }
    return null;
  };
  const blocks = [], images = [], visualScopeUnits = [];
  const omittedReasons = {};
  let omittedUnits = 0;
  for (const unit of units) {
    if (unit.noteText !== undefined) {
      blocks.push(unit.noteText.trim());
      continue;
    }
    if (overlays.includes(unit) || !visible(unit)) continue;
    // innerTextに含まれうるopacity:0や部分的なクリップを含む単位は採用しない。
    let problem = displayProblem(unit);
    if (!problem) {
      const ignoredDecorativeSubtrees = new Set();
      for (const element of unit.querySelectorAll('*')) {
        if (!(element instanceof HTMLElement)) continue;
        let insideIgnoredDecoration = false;
        for (let ancestor = element.parentElement; ancestor && ancestor !== unit; ancestor = ancestor.parentElement) {
          if (ignoredDecorativeSubtrees.has(ancestor)) {
            insideIgnoredDecoration = true;
            break;
          }
        }
        if (insideIgnoredDecoration) continue;
        const style = getComputedStyle(element);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        const rect = element.getBoundingClientRect();
        // brなどの幅を持たない構造要素は、非表示の本文として数えない。
        if (rect.width === 0 || rect.height === 0) continue;
        // Decorative controls (for example Brain's icon-only copy button) may
        // be transparent without hiding any article text. Only reject a
        // transparent descendant when it actually contains text.
        if (Number(style.opacity) === 0) {
          if (element.textContent.trim()) problem = 'transparent_descendant';
          else {
            // A transparent, textless control may contain visible-sized SVG/button
            // descendants. Ignore that decorative subtree without dropping the
            // surrounding article paragraph.
            ignoredDecorativeSubtrees.add(element);
            continue;
          }
        } else if (style.contentVisibility === 'hidden') problem = 'content_visibility_hidden';
        else problem = displayProblem(element);
        if (problem) break;
      }
    }
    if (problem) {
      const pixelCapturable = site === 'brain'
        ? ['fade_overlap', 'clipped_horizontal', 'clipped_vertical'].includes(problem)
        : ['note', 'tips'].includes(site) && ['clipped_horizontal', 'clipped_vertical'].includes(problem);
      if (pixelCapturable) {
        if (selectionBlocked(unit)) return fail('COPY_GUARD_SUSPECTED');
        visualScopeUnits.push(units.indexOf(unit));
      }
      omittedUnits++;
      omittedReasons[problem] = (omittedReasons[problem] ?? 0) + 1;
      continue;
    }
    if (selectionBlocked(unit)) return fail('COPY_GUARD_SUSPECTED');
    const text = unit.innerText.trim();
    if (text) blocks.push(text);
    for (const img of unit.querySelectorAll('img')) {
      const rect = img.getBoundingClientRect();
      const emptyBrainPlaceholder = site === 'brain' && img.complete && img.naturalWidth === 0
        && rect.width <= 2 && rect.height <= 2;
      if (!emptyBrainPlaceholder && !displayProblem(img)) images.push({
        loaded: img.complete && img.naturalWidth > 0,
        elementIndex: [...document.images].indexOf(img),
        // altは画像本文の読取り結果として代用しない。URLもこの試験で保存しない。
      });
    }
  }
  if (site === 'note') {
    const article = root.closest('article');
    for (const img of article?.querySelectorAll('figure img') ?? []) {
      if (root.contains(img) || !(img.compareDocumentPosition(root) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      if (!displayProblem(img)) images.push({ loaded: img.complete && img.naturalWidth > 0,
        elementIndex: [...document.images].indexOf(img) });
    }
  }
  const priceLabels = site === 'note' && !root?.closest('.p-article__body') && priceZone
    ? [...priceZone.innerText.matchAll(/[¥￥]\s*(?:\d{1,3}(?:,\d{3})+|\d+)/g)].map(match => match[0].replace(/\s+/g, ' '))
    : priceZone ? allVisible(priceZone, priceSelector)
      .map(element => element.innerText.trim()).filter(text => /^[¥￥]\s*[\d,]+$/.test(text)) : [];
  return {
    status: 'extracted', site, title: document.title,
    blocks, priceLabels, imageCount: images.length,
    publicImageIndices: images.map(img => img.elementIndex),
    unloadedImageCount: images.filter(img => !img.loaded).length,
    omittedUnits, omittedReasons, visualScopeUnits, coverage: omittedUnits ? 'partial_visible_text' : 'scoped_visible_text',
    evidence: { boundary: boundarySelector, body: bodySelector, price: priceSelector },
  };
}
