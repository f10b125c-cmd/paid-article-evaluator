import { spawn as nodeSpawn } from 'node:child_process';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadPipelineConfig } from './evaluate.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const parseJSON = async path => {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
};
async function persistJSON(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, path);
}
function killGroup(pid, signal) {
  if (!Number.isSafeInteger(pid) || pid < 2) return;
  try { process.kill(process.platform === 'win32' ? pid : -pid, signal); } catch { /* process already exited */ }
}
function timeoutPoint(record, now, config, launchStartedAt) {
  if (record?.status !== 'running') return null;
  const lastRunningStep = [...(record.steps ?? [])].reverse().find(event => event.status === 'running' && Number.isFinite(Date.parse(event.startedAt)));
  const activeStep = Number.isFinite(Date.parse(record.activeStep?.startedAt)) ? record.activeStep : lastRunningStep;
  const phaseStartedAt = Date.parse(activeStep?.startedAt);
  const articleStartedAt = Date.parse(record.activeArticle?.startedAt);
  const points = [];
  if (Number.isFinite(phaseStartedAt)) points.push({ step: activeStep.step,
    startedAt: activeStep.startedAt, thresholdMs: config.watchdogStepMs });
  if (Number.isFinite(articleStartedAt)) points.push({ step: 'ARTICLE',
    startedAt: record.activeArticle.startedAt, thresholdMs: config.watchdogArticleMs,
    site: record.activeArticle.site, url: record.activeArticle.url });
  if (!points.length && Number.isFinite(Date.parse(record.startedAt)) && Date.parse(record.startedAt) >= launchStartedAt) {
    const lastEvent = [...(record.steps ?? [])].reverse().find(event => Number.isFinite(Date.parse(event.endedAt ?? event.startedAt)));
    points.push({ step: lastEvent?.step ?? 'PIPELINE_STARTUP',
      startedAt: lastEvent?.endedAt ?? lastEvent?.startedAt ?? record.startedAt, thresholdMs: config.watchdogStepMs });
  }
  const expired = points.filter(point => now - Date.parse(point.startedAt) >= point.thresholdMs)
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  return expired[0] ?? null;
}
function runLeaseIsolated({ cwd, config, action, leaseId, spawnProcess }) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawnProcess(process.execPath, [join(cwd, 'scripts/pipeline-lease-helper.mjs'), action], {
        cwd, env: { ...process.env, ARTICLE_PIPELINE_LEASE: JSON.stringify({ owner: config.workerOwner, leaseId }) },
        detached: process.platform !== 'win32', stdio: 'ignore',
      });
    } catch { resolve(false); return; }
    let settled = false, hardTimer;
    const finish = value => {
      if (settled) return;
      settled = true; clearTimeout(timer); clearTimeout(hardTimer); resolve(value);
    };
    const timer = setTimeout(() => {
      killGroup(child.pid, 'SIGTERM');
      hardTimer = setTimeout(() => { killGroup(child.pid, 'SIGKILL'); finish(false); }, 1000);
      hardTimer.unref();
    }, 3000);
    timer.unref();
    child.once('close', code => finish(code === 0));
    child.once('error', () => finish(false));
  });
}

async function closeInterruptedRun({ cwd, config, record, code, stop, detectedAt, now, spawnProcess }) {
  const runtime = join(cwd, '.codex-runtime/pipeline');
  const runId = record?.runId;
  if (!runId || !/^[a-f0-9-]{36}$/.test(runId)) return null;
  const runPath = join(runtime, 'runs', `${runId}.json`), saved = await parseJSON(runPath).catch(() => null);
  if (saved?.runId !== runId || saved.status !== 'running') return null;
  const endedAt = detectedAt, elapsedMs = Math.max(0, now() - Date.parse(saved.startedAt));
  const run = { ...saved, status: 'interrupted', endedAt, elapsedMs,
    interruption: { code, step: stop.step, startedAt: stop.startedAt, detectedAt, thresholdMs: stop.thresholdMs } };
  const runningSteps = (run.steps ?? []).filter(event => event.status === 'running');
  for (const event of runningSteps) Object.assign(event, { status: 'timed_out', endedAt,
    elapsedMs: Math.max(0, now() - Date.parse(event.startedAt)), failureCode: code });
  run.activeStep = { ...(run.activeStep ?? runningSteps.at(-1) ?? {}), step: stop.step, status: 'timed_out', endedAt,
    failureCode: code };
  if (run.activeArticle) {
    const article = run.articles?.find(item => item.url === run.activeArticle.url);
    if (article && !article.localSaved) Object.assign(article, { status: 'held',
      holdReason: code === 'PIPELINE_WATCHDOG_TIMEOUT' ? '工程の監視時間上限' : '前回の実行中断', endedAt,
      failure: { step: stop.step, code, reason: code === 'PIPELINE_WATCHDOG_TIMEOUT' ? '規定時間超過' : '管理プロセスの予期しない終了' } });
    run.interruptedArticle = { site: run.activeArticle.site, url: run.activeArticle.url,
      reason: code === 'PIPELINE_WATCHDOG_TIMEOUT' ? '工程の監視時間上限' : '前回の実行中断' };
  }
  if (run.syncBatch?.status === 'running') {
    run.syncBatch.status = 'interrupted'; run.syncBatch.endedAt = endedAt; run.syncBatch.failure = code;
  }
  if (Array.isArray(run.syncBatches) && run.syncBatches.at(-1)?.status === 'running') {
    run.syncBatches.at(-1).status = 'interrupted'; run.syncBatches.at(-1).endedAt = endedAt;
    run.syncBatches.at(-1).failure = code;
  }
  await persistJSON(runPath, run);
  const latestPath = join(runtime, 'latest-run.json'), latestRecord = await parseJSON(latestPath).catch(() => null);
  if (latestRecord?.runId === runId) await persistJSON(latestPath, run);
  if (saved.leaseId) await runLeaseIsolated({ cwd, config, action: 'release', leaseId: saved.leaseId, spawnProcess });
  return { runId, endedAt };
}

export async function supervisePipeline({ cwd = process.cwd(), args = [], workerPath, pollMs = 15_000,
  now = () => Date.now(), spawnProcess = nodeSpawn } = {}) {
  const config = await loadPipelineConfig(cwd), launchStartedAt = now();
  if (!workerPath) throw new Error('PIPELINE_WORKER_PATH_REQUIRED');
  const child = spawnProcess(process.execPath, [workerPath, ...args], { cwd,
    env: { ...process.env, ARTICLE_PIPELINE_SUPERVISED_WORKER: '1' }, detached: process.platform !== 'win32',
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  let activeChildPid = null, closed = false, closeResult = null, leaseHeartbeatAttemptAt = 0, observedRun = null;
  const closePromise = new Promise(resolve => {
    child.once('close', (code, signal) => { closed = true; closeResult = { code, signal }; resolve(closeResult); });
    child.once('error', error => { if (!closed) { closed = true; closeResult = { code: null, signal: null, error: error.code ?? 'SPAWN_FAILED' }; resolve(closeResult); } });
  });
  child.on('message', message => {
    if (message?.type === 'pipeline-child' && Number.isSafeInteger(message.pid)) activeChildPid = message.pid;
    if (message?.type === 'pipeline-child-exit' && activeChildPid === message.pid) activeChildPid = null;
  });
  const runtime = join(cwd, '.codex-runtime/pipeline');
  while (!closed) {
    await Promise.race([closePromise, delay(pollMs)]);
    if (closed) break;
    const latestCandidate = await Promise.race([parseJSON(join(runtime, 'latest-run.json')).catch(() => null), delay(1500).then(() => null)]);
    if (Number.isFinite(Date.parse(latestCandidate?.startedAt))
      && Date.parse(latestCandidate.startedAt) >= launchStartedAt - 5000) observedRun = latestCandidate;
    // Never perform synchronous SQLite lease work in the watchdog's event loop.
    // A separate helper can hang on File Provider I/O without stopping timeout checks.
    const latest = observedRun;
    if (latest?.status === 'running' && latest.leaseId && now() - leaseHeartbeatAttemptAt >= config.heartbeatMs) {
      leaseHeartbeatAttemptAt = now();
      await runLeaseIsolated({ cwd, config, action: 'heartbeat', leaseId: latest.leaseId, spawnProcess });
    }
    const point = timeoutPoint(latest, now(), config, launchStartedAt);
    const hardTimeout = now() - launchStartedAt >= config.maxRunMs + config.watchdogStepMs;
    const startupTimeout = !latest && now() - launchStartedAt >= config.watchdogStepMs;
    if (!point && !hardTimeout && !startupTimeout) continue;
    const detectedAt = new Date(now()).toISOString();
    const stop = point ?? (startupTimeout
      ? { step: 'PIPELINE_STARTUP', startedAt: new Date(launchStartedAt).toISOString(), thresholdMs: config.watchdogStepMs }
      : { step: 'PIPELINE_HARD_LIMIT', startedAt: new Date(launchStartedAt).toISOString(),
        thresholdMs: config.maxRunMs + config.watchdogStepMs });
    if (activeChildPid) killGroup(activeChildPid, 'SIGTERM');
    killGroup(child.pid, 'SIGTERM');
    await Promise.race([closePromise, delay(5000)]);
    if (!closed) {
      if (activeChildPid) killGroup(activeChildPid, 'SIGKILL');
      killGroup(child.pid, 'SIGKILL');
      await Promise.race([closePromise, delay(5000)]);
    }
    if (!closed) throw new Error('PIPELINE_WATCHDOG_CANNOT_CONFIRM_WORKER_EXIT');
    if (latest?.runId) await closeInterruptedRun({ cwd, config, record: latest, code: 'PIPELINE_WATCHDOG_TIMEOUT', stop, detectedAt, now, spawnProcess });
    else {
      const lease = await Promise.race([parseJSON(join(cwd, '.app-data/operations/run-lease.json')).catch(() => null), delay(1500).then(() => null)]);
      if (lease?.owner === config.workerOwner && Date.parse(lease.acquiredAt) >= launchStartedAt - 5000 && lease.leaseId)
        await runLeaseIsolated({ cwd, config, action: 'release', leaseId: lease.leaseId, spawnProcess });
    }
    return { status: 'interrupted', code: 'PIPELINE_WATCHDOG_TIMEOUT', step: stop.step,
      runId: latest?.runId, detectedAt, thresholdMs: stop.thresholdMs };
  }
  const latest = await parseJSON(join(runtime, 'latest-run.json')).catch(() => null);
  if (latest?.status === 'running' && Date.parse(latest.startedAt) >= launchStartedAt - 5000) {
    const detectedAt = new Date(now()).toISOString(), stop = { step: latest.activeStep?.step ?? 'WORKER_EXIT',
      startedAt: latest.activeStep?.startedAt ?? latest.startedAt, thresholdMs: 0 };
    await closeInterruptedRun({ cwd, config, record: latest, code: 'PIPELINE_WORKER_EXITED', stop, detectedAt, now, spawnProcess });
    return { status: 'interrupted', code: 'PIPELINE_WORKER_EXITED', step: stop.step,
      runId: latest.runId, detectedAt, thresholdMs: 0 };
  }
  return { status: 'worker_exited', ...closeResult };
}
