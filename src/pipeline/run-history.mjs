import { join } from 'node:path';
import { readdir } from 'node:fs/promises';
import { readJSON } from '../operations/batches.mjs';

const runFile = /^[a-f0-9-]{36}\.json$/;

function closeAsInterrupted(record, now) {
  const started = Date.parse(record.startedAt);
  if (record.status !== 'running' || !Number.isFinite(started) || started > now.getTime()) return null;
  return { ...record, status: 'interrupted', endedAt: now.toISOString(), elapsedMs: Math.max(0, now.getTime() - started),
    interruption: { code: 'PROCESS_INTERRUPTED', detectedAt: now.toISOString() } };
}

// Called only after the next worker owns the exclusive pipeline lease.
export async function closeInterruptedRuns({ runtimeDir, now = new Date(), currentRunId, persist }) {
  const directory = join(runtimeDir, 'runs');
  let names;
  try { names = await readdir(directory); }
  catch (error) { if (error.code === 'ENOENT') names = []; else throw error; }
  const interrupted = [];
  for (const name of names) {
    if (!runFile.test(name)) continue;
    const path = join(directory, name), record = await readJSON(path);
    if (!record || record.runId === currentRunId) continue;
    const closed = closeAsInterrupted(record, now);
    if (!closed) continue;
    await persist(path, closed);
    interrupted.push({ runId: closed.runId, startedAt: closed.startedAt, endedAt: closed.endedAt, elapsedMs: closed.elapsedMs });
  }
  const latestPath = join(runtimeDir, 'latest-run.json'), latest = await readJSON(latestPath);
  if (latest?.runId !== currentRunId) {
    const closed = closeAsInterrupted(latest ?? {}, now);
    if (closed) {
      await persist(latestPath, closed);
      if (!interrupted.some(run => run.runId === closed.runId))
        interrupted.push({ runId: closed.runId, startedAt: closed.startedAt, endedAt: closed.endedAt, elapsedMs: closed.elapsedMs });
    }
  }
  return interrupted;
}

export async function listInterruptedRuns(runtimeDir, { from = -Infinity, through = Infinity } = {}) {
  const directory = join(runtimeDir, 'runs');
  let names;
  try { names = await readdir(directory); }
  catch (error) { if (error.code === 'ENOENT') return []; else throw error; }
  const runs = [];
  for (const name of names) {
    if (!runFile.test(name)) continue;
    const record = await readJSON(join(directory, name));
    const started = Date.parse(record?.startedAt);
    if (record?.status === 'interrupted' && Number.isFinite(started) && started >= from && started <= through)
      runs.push({ runId: record.runId, startedAt: record.startedAt, endedAt: record.endedAt });
  }
  return runs.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
}

// Count the trailing run streak for one URL. This is used when state.active
// proves which article was interrupted even though the old run lacks steps.
export async function countConsecutiveInterruptedArticleRuns(runtimeDir, url, { excludeRunId } = {}) {
  const directory = join(runtimeDir, 'runs');
  let names;
  try { names = await readdir(directory); }
  catch (error) { if (error.code === 'ENOENT') return 0; else throw error; }
  const runs = [];
  for (const name of names) {
    if (!runFile.test(name)) continue;
    const record = await readJSON(join(directory, name));
    if (record?.runId === excludeRunId) continue;
    if (!Number.isFinite(Date.parse(record?.startedAt))) continue;
    runs.push({ status: record.status, startedAt: record.startedAt,
      hasActiveArticle: (record.articles ?? []).some(article => article.url === url
        && !Object.keys(article.steps ?? {}).length
        && (!article.status || article.status === 'held' && article.failure?.code === 'PREVIOUS_RUN_INTERRUPTED')) });
  }
  runs.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  let count = 0;
  for (let i = runs.length - 1; i >= 0; i--) {
    if (runs[i].status !== 'interrupted' || !runs[i].hasActiveArticle) break;
    count++;
  }
  return count;
}
