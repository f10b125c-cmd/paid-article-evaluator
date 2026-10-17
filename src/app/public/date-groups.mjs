const dateParts = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
});
const weekday = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', weekday: 'short' });

function tokyoDate(value) {
  if (!value || !Number.isFinite(Date.parse(value))) return null;
  const parts = Object.fromEntries(dateParts.formatToParts(new Date(value))
    .filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
  const key = `${parts.year}-${parts.month}-${parts.day}`;
  return { key, label: `${parts.year}年${Number(parts.month)}月${Number(parts.day)}日（${weekday.format(new Date(value))}）` };
}

export function groupByTokyoDate(items, dateOf) {
  const groups = new Map();
  for (const item of items) {
    const date = tokyoDate(dateOf(item));
    const key = date?.key ?? 'unknown';
    if (!groups.has(key)) groups.set(key, { key, label: date?.label ?? '日付不明', items: [] });
    groups.get(key).items.push(item);
  }
  return [...groups.values()].sort((left, right) => {
    if (left.key === 'unknown') return right.key === 'unknown' ? 0 : 1;
    if (right.key === 'unknown') return -1;
    return right.key.localeCompare(left.key);
  });
}
