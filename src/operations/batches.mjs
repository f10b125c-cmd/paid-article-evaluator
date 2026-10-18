import { mkdir, readFile, readdir, writeFile, rename, open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { assertPipelineLease } from './lease-guard.mjs';

export const tokyoDay = value => new Date(new Date(value).getTime() + 9 * 3600_000).toISOString().slice(0, 10);
export function dueBatchDate(now = new Date()) {
  return new Date(new Date(now).getTime() + 9 * 3600_000 - 23 * 3600_000).toISOString().slice(0, 10);
}
export function validBatchDate(date) {
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
    && Number.isFinite(Date.parse(`${date}T00:00:00Z`)) && new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date;
}
export async function atomicJSON(path, value) {
  await assertPipelineLease();
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, path);
}
export async function readJSON(path, fallback = null) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}
export async function readBatch(date, baseDir = resolve('.app-data')) {
  if (!validBatchDate(date)) throw new Error('INVALID_BATCH_DATE');
  return readJSON(join(baseDir, 'discovery/batches', `${date}.json`));
}
export async function listBatches(baseDir = resolve('.app-data')) {
  let names;
  try { names = await readdir(join(baseDir, 'discovery/batches')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return Promise.all(names.filter(name => validBatchDate(name.slice(0, -5)) && name.endsWith('.json')).sort().reverse()
    .map(name => readBatch(name.slice(0, -5), baseDir)));
}
export async function saveBatch(snapshot, { date = dueBatchDate(snapshot.observedAt), repair = false,
  baseDir = resolve('.app-data') } = {}) {
  await assertPipelineLease();
  if (!validBatchDate(date) || !Number.isFinite(Date.parse(snapshot?.observedAt))) throw new Error('INVALID_BATCH');
  const directory = join(baseDir, 'discovery/batches');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const previous = await readBatch(date, baseDir);
  // 古い表示用候補やキューの個人状態を日次取得の原本に混ぜない。
  const { queue, ...publicSnapshot } = snapshot;
  if (previous && !repair) {
    if (previous.observedAt === snapshot.observedAt) return previous;
    throw new Error('BATCH_ALREADY_COLLECTED_USE_REPAIR');
  }
  const next = structuredClone(publicSnapshot);
  if (previous) {
    for (const site of ['brain', 'note', 'tips']) for (const kind of ['new', 'popular']) {
      const key = `${site}_${kind}`, oldCoverage = previous.coverage?.[key];
      if (!previous.stale?.[key] && oldCoverage?.status === 'target_reached') {
        next[kind][site] = previous[kind][site];
        next.coverage[key] = oldCoverage; next.stale[key] = false;
        next.sources = next.sources.filter(s => s.site !== site || s.kind !== kind)
          .concat(previous.sources.filter(s => s.site === site && s.kind === kind));
      } else if (!next.stale?.[key]) {
        const target = kind === 'new' ? 50 : 8;
        const oldItems = previous.stale?.[key] ? [] : previous[kind]?.[site] ?? [];
        next[kind][site] = [...new Map([...oldItems, ...next[kind][site]].map(a => [a.url, a])).values()].slice(0, target);
        next.coverage[key].selected = next[kind][site].length;
      }
    }
  }
  next.batchDate = date;
  next.scheduledAt = `${date}T14:00:00.000Z`;
  next.observedAt = previous?.observedAt ?? snapshot.observedAt;
  next.lastCollectionAt = snapshot.observedAt;
  const historyDir = join(directory, date);
  await mkdir(historyDir, { recursive: true, mode: 0o700 });
  const hash = createHash('sha256').update(JSON.stringify(next)).digest('hex').slice(0, 16);
  const historyPath = join(historyDir, `${snapshot.observedAt.replaceAll(':', '-')}-${hash}.json`);
  try {
    const handle = await open(historyPath, 'wx', 0o600);
    try { await handle.writeFile(`${JSON.stringify(next, null, 2)}\n`); } finally { await handle.close(); }
  } catch (error) { if (error.code !== 'EEXIST') throw error; }
  await atomicJSON(join(directory, `${date}.json`), next);
  return next;
}
