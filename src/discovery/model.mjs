const hosts = { brain: 'brain-market.com', note: 'note.com', tips: 'tips.jp' };
const paths = {
  brain: /^\/u\/[^/]+\/a\/[^/]+\/?$/,
  note: /^\/[^/]+\/n\/[^/]+\/?$/,
  tips: /^\/u\/[^/]+\/a\/[^/]+\/?$/,
};

export function canonicalArticleUrl(site, value) {
  try {
    const url = new URL(value);
    if (!hosts[site] || url.protocol !== 'https:' || url.hostname !== hosts[site]
      || url.username || url.password || url.port || !paths[site].test(url.pathname)) return null;
    return `${url.origin}${url.pathname.replace(/\/$/, '')}`;
  } catch { return null; }
}

export function canonicalFavoriteUrl(value) {
  try {
    const host = new URL(value).hostname;
    const site = Object.entries(hosts).find(([, hostname]) => hostname === host)?.[0];
    return site ? canonicalArticleUrl(site, value) : null;
  } catch { return null; }
}

function listedPrice(lines) {
  const prices = new Set();
  for (const line of lines) {
    const match = line.match(/^[¥￥]\s*((?:\d{1,3}(?:,\d{3})+)|\d+)$/u);
    if (!match) continue;
    const price = Number(match[1].replaceAll(',', ''));
    if (Number.isSafeInteger(price) && price > 0) prices.add(price);
  }
  return prices.size === 1 ? [...prices][0] : null;
}

export function normalizeListing(site, raw, genreHint = '') {
  const url = canonicalArticleUrl(site, raw.href);
  const lines = String(raw.text ?? '').split('\n').map(line => line.trim()).filter(Boolean);
  const title = String(raw.title || lines[0] || '').trim();
  const genre = String(site === 'note' ? genreHint : raw.genre || lines[1] || genreHint).trim();
  if (!url || title.length < 3 || title.length > 300) return null;
  return { site, url, title, genre: genre.slice(0, 40) || '未分類', priceJPY: listedPrice(lines) };
}

export function chooseListings(sources, site, kind, limit) {
  if (limit === 0) return [];
  const groups = sources.filter(source => source.site === site && source.kind === kind && source.status === 'ok')
    .map(source => source.items);
  const chosen = [], seen = new Set();
  if (site === 'tips') {
    for (const items of groups) for (const item of items) {
      if (!seen.has(item.url)) { seen.add(item.url); chosen.push(item); }
      if (chosen.length === limit) return chosen;
    }
    return chosen;
  }
  for (let index = 0; chosen.length < limit; index++) {
    let found = false;
    for (const items of groups) {
      if (!items[index]) continue;
      found = true;
      const item = items[index];
      if (!seen.has(item.url)) { seen.add(item.url); chosen.push(item); }
      if (chosen.length === limit) break;
    }
    if (!found) break;
  }
  return chosen;
}

export function appendUniqueListings(target, candidates, limit) {
  const seen = new Set(target.map(item => item.url));
  for (const item of candidates) {
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    target.push(item);
    if (target.length >= limit) break;
  }
  return target;
}

export function discoveryLimitReached(sources, site, kind, limit) {
  if (limit < 1) return true;
  const uniqueUrls = new Set(sources.filter(source => source.site === site && source.kind === kind && source.status === 'ok')
    .flatMap(source => source.items.map(item => item.url)));
  return uniqueUrls.size >= limit;
}

export function mergeDiscovery(previous, sources, runAt, limits = {}) {
  const selectedLimits = { new: limits.new ?? 50, popular: limits.popular ?? 8 };
  for (const limit of Object.values(selectedLimits))
    if (!Number.isInteger(limit) || limit < 0 || limit > 80) throw new Error('INVALID_DISCOVERY_LIMIT');
  const oldHistory = previous?.history ?? {}, history = { ...oldHistory };
  const latest = { version: 1, observedAt: runAt, sources: sources.map(({ items, ...source }) => ({ ...source, count: items.length })),
    new: {}, popular: {}, stale: {}, coverage: {} };
  for (const site of Object.keys(hosts)) {
    for (const kind of ['new', 'popular']) {
      const successful = sources.some(source => source.site === site && source.kind === kind && source.status === 'ok');
      const selected = successful ? chooseListings(sources, site, kind, selectedLimits[kind])
        : previous?.latest?.[kind]?.[site] ?? [];
      latest[kind][site] = selected.map(item => {
        const firstSeenAt = history[item.url]?.firstSeenAt ?? runAt;
        const lastSeenAt = successful
          ? item.observedAt ?? runAt
          : history[item.url]?.lastSeenAt ?? item.lastSeenAt ?? item.observedAt ?? firstSeenAt;
        if (successful) history[item.url] = { ...item, firstSeenAt, lastSeenAt };
        return { ...item, firstSeenAt, lastSeenAt };
      });
      latest.stale[`${site}_${kind}`] = !successful;
      const target = selectedLimits[kind];
      const matchingSources = sources.filter(source => source.site === site && source.kind === kind);
      const failedSources = matchingSources.filter(source => source.status === 'failed').map(source => source.label);
      const currentCount = successful ? latest[kind][site].length : 0;
      latest.coverage[`${site}_${kind}`] = {
        target,
        selected: currentCount,
        reachedTarget: target === 0 || (successful && currentCount >= target),
        status: target === 0 ? 'disabled'
          : !successful ? 'unavailable'
            : currentCount >= target ? failedSources.length ? 'target_reached_with_source_failure' : 'target_reached'
            : successful ? 'target_shortfall' : 'unavailable',
        failedSources,
      };
    }
  }
  return { latest, history };
}
