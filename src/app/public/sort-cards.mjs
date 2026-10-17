const SORT_MODES = new Set(['score-desc', 'score-asc', 'price-asc', 'price-desc']);

/** Keeps dated groups in high, middle, low score bands; unrated items come last. */
export function sortByScoreBand(items, scoreOf = () => null) {
  const bandOf = value => !Number.isFinite(value) ? 3 : value >= 80 ? 0 : value >= 51 ? 1 : 2;
  return items
    .map((item, index) => ({ item, index, band: bandOf(scoreOf(item)) }))
    .sort((left, right) => left.band - right.band || left.index - right.index)
    .map(entry => entry.item);
}

/** Sorts a copied list, keeps ties stable, and places missing values at the end. */
export function sortCards(items, mode, { scoreOf = () => null, priceOf = () => null } = {}) {
  if (!SORT_MODES.has(mode)) return [...items];

  const byScore = mode.startsWith('score-');
  const descending = mode.endsWith('desc');
  return items
    .map((item, index) => ({ item, index, value: byScore ? scoreOf(item) : priceOf(item) }))
    .sort((left, right) => {
      const leftHasValue = Number.isFinite(left.value);
      const rightHasValue = Number.isFinite(right.value);
      if (!leftHasValue || !rightHasValue) {
        if (leftHasValue !== rightHasValue) return leftHasValue ? -1 : 1;
        return left.index - right.index;
      }

      const difference = descending ? right.value - left.value : left.value - right.value;
      return difference || left.index - right.index;
    })
    .map(entry => entry.item);
}
