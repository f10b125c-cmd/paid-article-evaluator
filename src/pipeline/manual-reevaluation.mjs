import { mkdir, readFile, rename, rm, writeFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { listReports } from '../reports/report-store.mjs';
import { stagePublicCandidate } from '../acquisition/stage-public-candidate.mjs';
import { evaluateStaged, saveEvaluated } from './evaluate.mjs';
import { runCommand } from './command.mjs';
import { runLease } from '../operations/control.mjs';
import { acquireFileLock } from '../operations/file-lock.mjs';

const owner = 'manual-reevaluation-q70-3000';
const criteria = { qualityMinimum: 70, priceMaximumJPY: 3000 };
const estimatePerArticle = { elapsedMs: 69_754, inputTokens: 18_893, outputTokens: 4_300 };
const progressVersion = 1;
const isTarget = report => report?.scores?.Q?.score >= criteria.qualityMinimum
  && Number.isInteger(report?.source?.priceJPY) && report.source.priceJPY <= criteria.priceMaximumJPY;
const reportOrder = (a, b) => String(a.evaluatedAt).localeCompare(String(b.evaluatedAt)) || a.id.localeCompare(b.id);
const safeFailure = error => {
  const value = error?.code ?? error?.message;
  return /^[A-Z][A-Z0-9_]{2,100}$/.test(value ?? '') ? value : 'REEVALUATION_FAILED';
};

async function readJSON(path, fallback = null) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

async function writeJSON(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

function nextHourBoundary(now) {
  const result = new Date(now);
  result.setMinutes(0, 0, 0);
  result.setHours(result.getHours() + 1);
  return result;
}

async function executeSync({ cwd, ids, command }) {
  const sync = await command({ executable: process.execPath,
    args: [join(cwd, 'scripts/sync-cloudflare.mjs'), ...ids.map(id => `--force-report=${id}`)], cwd, timeoutMs: 600_000 });
  if (sync.code !== 0 || sync.timedOut || sync.outputLimit)
    throw Object.assign(new Error('REEVALUATION_SYNC_FAILED'), { code: 'REEVALUATION_SYNC_FAILED' });

  const verification = await command({ executable: process.execPath,
    args: [join(cwd, 'scripts/verify-pipeline-sync.mjs'), ...ids.map(id => `--id=${id}`)], cwd, timeoutMs: 600_000 });
  if (verification.code !== 0 || verification.timedOut || verification.outputLimit)
    throw Object.assign(new Error('REEVALUATION_VERIFY_FAILED'), { code: 'REEVALUATION_VERIFY_FAILED' });
  let result;
  try { result = JSON.parse(verification.stdout.trim().split('\n').at(-1)); }
  catch { throw Object.assign(new Error('REEVALUATION_VERIFY_INVALID'), { code: 'REEVALUATION_VERIFY_INVALID' }); }
  if (result.status !== 'verified' || result.count !== ids.length
    || ids.some(id => !/^[a-f0-9]{64}$/.test(result.fingerprints?.[id] ?? '')))
    throw Object.assign(new Error('REEVALUATION_SYNC_FINGERPRINT_MISMATCH'), { code: 'REEVALUATION_SYNC_FINGERPRINT_MISMATCH' });
  return result.fingerprints;
}

export async function runManualReevaluation({ cwd = process.cwd(), execute = false, clock = () => new Date(),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), boundaryGuardMs = 45 * 60_000,
  pipelineLaunchGraceMs = 90_000, dependencies = {}, onPlan = () => {} } = {}) {
  cwd = await realpath(cwd);
  const reportsDir = join(cwd, '.app-data');
  const progressRoot = join(cwd, '.codex-runtime/manual-staging/reevaluation-quality70-budget3000');
  const progressPath = join(progressRoot, 'progress.json');
  const deps = { listReports, stagePublicCandidate, evaluateStaged, saveEvaluated, runCommand, runLease, ...dependencies };
  const reports = await deps.listReports(reportsDir);
  const byId = new Map(reports.map(report => [report.id, report]));
  const savedProgress = execute ? await readJSON(progressPath) : null;
  if (savedProgress && savedProgress.version !== progressVersion) throw new Error('REEVALUATION_PROGRESS_VERSION_UNSUPPORTED');
  const targets = savedProgress
    ? savedProgress.targetIds.map(id => byId.get(id)).filter(Boolean)
    : reports.filter(isTarget).sort(reportOrder);
  if (savedProgress && targets.length !== savedProgress.targetIds.length) throw new Error('REEVALUATION_TARGET_MISSING');
  const count = savedProgress?.targetIds.length ?? targets.length;
  const estimate = Object.fromEntries(Object.entries(estimatePerArticle).map(([key, value]) => [key, value * count]));
  const plan = { selected: count, criteria, estimate, mode: execute ? 'execute' : 'planned' };
  onPlan(plan);
  if (!execute) return { ...plan, status: 'planned' };

  const runLock = await acquireFileLock(join(progressRoot, 'run.lock'), 'REEVALUATION_ALREADY_RUNNING');
  try {
  let progress = savedProgress ?? { version: progressVersion, criteria, targetIds: targets.map(report => report.id),
    items: {}, createdAt: clock().toISOString() };
  for (const id of progress.targetIds) progress.items[id] ??= { status: 'pending', attempts: 0 };
  progress.lastStartedAt = clock().toISOString();
  progress.lastSelectedCount = count;
  await writeJSON(progressPath, progress);

  const priorLeaseEnv = process.env.ARTICLE_PIPELINE_LEASE;
  const restoreLeaseEnv = () => {
    if (priorLeaseEnv === undefined) delete process.env.ARTICLE_PIPELINE_LEASE;
    else process.env.ARTICLE_PIPELINE_LEASE = priorLeaseEnv;
  };
  let interrupted = false, syncFailure = false;
  const checkBoundary = async nextId => {
    const now = clock(), boundary = nextHourBoundary(now);
    if (boundary.getTime() - now.getTime() > boundaryGuardMs) return true;
    progress.checkpoint = { reason: 'WAITING_FOR_PIPELINE_WINDOW', nextId, boundaryAt: boundary.toISOString(), recordedAt: now.toISOString() };
    await writeJSON(progressPath, progress);
    await sleep(Math.max(0, boundary.getTime() + pipelineLaunchGraceMs - now.getTime()));
    const status = await deps.runLease('status', { baseDir: reportsDir, now: clock() });
    if (status.lease && !status.expired) {
      progress.checkpoint = { reason: 'PIPELINE_ACTIVE', nextId, pipelineOwner: status.lease.owner,
        recordedAt: clock().toISOString() };
      await writeJSON(progressPath, progress);
      interrupted = true;
      return false;
    }
    delete progress.checkpoint;
    await writeJSON(progressPath, progress);
    return true;
  };

  const withLease = async action => {
    const acquired = await deps.runLease('acquire', { owner, exclusive: true, baseDir: reportsDir, now: clock() });
    if (!acquired.acquired) return { acquired: false, lease: acquired.lease };
    const lease = { owner, leaseId: acquired.lease.leaseId };
    process.env.ARTICLE_PIPELINE_LEASE = JSON.stringify(lease);
    let heartbeatChain = Promise.resolve(), heartbeatError = null;
    const heartbeat = () => {
      heartbeatChain = heartbeatChain.then(() => deps.runLease('heartbeat', { ...lease, baseDir: reportsDir, now: clock() }))
        .catch(error => { heartbeatError = error; });
      return heartbeatChain;
    };
    const timer = setInterval(() => { void heartbeat(); }, 60_000);
    timer.unref?.();
    const assertOwned = async () => {
      await heartbeat();
      if (heartbeatError) throw Object.assign(new Error('RUN_LEASE_NOT_OWNED'), { code: 'RUN_LEASE_NOT_OWNED' });
    };
    try { return { acquired: true, result: await action({ lease, assertOwned, heartbeat }) }; }
    finally {
      clearInterval(timer);
      await heartbeatChain;
      restoreLeaseEnv();
      await deps.runLease('release', { ...lease, baseDir: reportsDir, now: clock() }).catch(() => {});
    }
  };

  const recordPipelineConflict = async (nextId, pipelineOwner = null) => {
    progress.checkpoint = { reason: 'PIPELINE_ACTIVE', nextId, pipelineOwner, recordedAt: clock().toISOString() };
    await writeJSON(progressPath, progress);
    interrupted = true;
  };

  const flushPendingSync = async () => {
    const pending = progress.targetIds.filter(id => progress.items[id]?.status === 'saved_pending_sync');
    for (let offset = 0; offset < pending.length; offset += 1000) {
      const ids = pending.slice(offset, offset + 1000);
      if (!await checkBoundary(ids[0])) return false;
      let run;
      try {
        run = await withLease(async ({ assertOwned }) => {
          for (const id of ids) {
            progress.activeId = id;
            progress.items[id].phase = 'sync';
            await writeJSON(progressPath, progress);
            await assertOwned();
          }
          const fingerprints = await executeSync({ cwd, ids, command: deps.runCommand });
          await assertOwned();
          for (const id of ids) {
            progress.items[id].status = 'synced';
            progress.items[id].phase = 'complete';
            progress.items[id].fingerprint = fingerprints[id];
            progress.items[id].syncedAt = clock().toISOString();
          }
          delete progress.activeId;
          await writeJSON(progressPath, progress);
        });
      } catch (error) {
        const leaseLost = ['RUN_LEASE_NOT_OWNED', 'RUN_LEASE_EXPIRED_REACQUIRE_REQUIRED'].includes(error?.code);
        if (leaseLost) {
          await recordPipelineConflict(ids[0], null);
          delete progress.activeId;
          await writeJSON(progressPath, progress);
          return false;
        }
        syncFailure = true;
        progress.checkpoint = { reason: 'SYNC_PENDING', ids, failureCode: safeFailure(error), recordedAt: clock().toISOString() };
        delete progress.activeId;
        await writeJSON(progressPath, progress);
        return false;
      }
      if (!run.acquired) {
        await recordPipelineConflict(ids[0], run.lease?.owner ?? null);
        return false;
      }
    }
    return true;
  };

  // Recover the narrow crash window after report save but before checkpoint persistence.
  for (const target of targets) {
    const state = progress.items[target.id];
    if (state.status === 'saving' && state.evaluatedAt && target.evaluatedAt === state.evaluatedAt) {
      state.status = 'saved_pending_sync'; state.reportId = target.id;
    }
  }
  // Previously saved reports are synced before any new evaluation on resume.
  if (progress.targetIds.some(id => progress.items[id]?.status === 'saved_pending_sync')) await flushPendingSync();

  if (!interrupted && !syncFailure) for (const report of targets) {
    const state = progress.items[report.id];
    if (state.status === 'synced' || state.status === 'saved_pending_sync') continue;
    if (!await checkBoundary(report.id)) break;

    const beganAt = clock();
    const run = await withLease(async ({ assertOwned }) => {
      state.status = 'processing'; state.phase = 'stage'; state.attempts = (state.attempts ?? 0) + 1;
      state.startedAt = beganAt.toISOString(); progress.activeId = report.id; delete progress.checkpoint;
      await writeJSON(progressPath, progress);
      let staged;
      try {
        await assertOwned();
        staged = await deps.stagePublicCandidate({ site: report.article.site, url: report.article.url,
          root: join(progressRoot, 'staging'), cwd });
        if (staged.status !== 'staged') throw Object.assign(new Error(staged.reason?.code ?? 'STAGE_FAILED'),
          { code: staged.reason?.code ?? 'STAGE_FAILED' });
        await assertOwned();
        const evaluation = await deps.evaluateStaged({ stagedPath: staged.path,
          stagingRoot: join(progressRoot, 'staging'), cwd, forceReevaluation: true });
        await assertOwned();
        let evaluatedData;
        try { evaluatedData = JSON.parse(await readFile(evaluation.inputPath, 'utf8')); } catch { evaluatedData = null; }
        state.status = 'saving'; state.phase = 'save'; state.evaluatedAt = evaluatedData?.evaluatedAt ?? null;
        state.reportId = evaluation.id ?? report.id;
        await writeJSON(progressPath, progress);
        const saved = await deps.saveEvaluated({ evaluation, cwd, reevaluateComplete: true });
        if (!['completed', 'already_saved'].includes(saved.status))
          throw Object.assign(new Error('REEVALUATION_SAVE_NOT_CONFIRMED'), { code: 'REEVALUATION_SAVE_NOT_CONFIRMED' });
        state.status = 'saving'; state.phase = 'confirm_save'; state.reportId = saved.id ?? state.reportId;
        state.savedAt = clock().toISOString(); state.recommendation = saved.recommendation ?? null;
        await writeJSON(progressPath, progress);
        const savedReport = (await deps.listReports(reportsDir)).find(item => item.id === state.reportId);
        if (!savedReport || state.evaluatedAt && savedReport.evaluatedAt !== state.evaluatedAt)
          throw Object.assign(new Error('REEVALUATION_SAVE_NOT_CONFIRMED'), { code: 'REEVALUATION_SAVE_NOT_CONFIRMED' });
        state.status = 'saved_pending_sync'; state.phase = 'sync';
        delete state.failureCode; delete progress.activeId;
        await writeJSON(progressPath, progress);
      } catch (error) {
        const leaseLost = ['RUN_LEASE_NOT_OWNED', 'RUN_LEASE_EXPIRED_REACQUIRE_REQUIRED'].includes(error?.code);
        state.failureCode = leaseLost ? undefined : safeFailure(error);
        if (leaseLost) {
          state.status = state.status === 'saved_pending_sync' ? 'saved_pending_sync' : 'pending';
          state.phase = state.status === 'saved_pending_sync' ? 'sync' : 'checkpoint';
          progress.checkpoint = { reason: 'PIPELINE_LEASE_LOST', nextId: report.id, recordedAt: clock().toISOString() };
        } else {
          if (state.status !== 'saved_pending_sync') state.status = 'failed';
          state.lastFailedAt = clock().toISOString();
          progress.checkpoint = { reason: state.status === 'saved_pending_sync' ? 'SYNC_PENDING' : 'ITEM_FAILED',
            nextId: report.id, failureCode: state.failureCode, recordedAt: clock().toISOString() };
        }
        delete progress.activeId;
        await writeJSON(progressPath, progress);
        if (leaseLost || state.status === 'saved_pending_sync') return { stop: true, error };
        return { stop: false, error };
      } finally {
        if (staged?.path) await rm(dirname(staged.path), { recursive: true, force: true });
      }
      return { stop: false };
    });

    if (!run.acquired) { await recordPipelineConflict(report.id, run.lease?.owner ?? null); break; }
    if (run.result?.stop) {
      interrupted = ['RUN_LEASE_NOT_OWNED', 'RUN_LEASE_EXPIRED_REACQUIRE_REQUIRED'].includes(run.result.error?.code);
      syncFailure = progress.items[report.id].status === 'saved_pending_sync';
      if (interrupted || syncFailure) break;
    }
    const nextBoundary = nextHourBoundary(beganAt);
    if (beganAt.getTime() < nextBoundary.getTime() && clock().getTime() >= nextBoundary.getTime()) {
      progress.checkpoint = { reason: 'PIPELINE_WINDOW_REACHED',
        nextId: progress.targetIds[progress.targetIds.indexOf(report.id) + 1] ?? null,
        boundaryAt: nextBoundary.toISOString(), recordedAt: clock().toISOString() };
      await writeJSON(progressPath, progress);
      interrupted = true;
      break;
    }
  }

  if (!interrupted && !syncFailure && progress.targetIds.some(id => progress.items[id]?.status === 'saved_pending_sync'))
    await flushPendingSync();

  restoreLeaseEnv();
  const synced = Object.values(progress.items).filter(item => item.status === 'synced').length;
  const pendingSync = Object.values(progress.items).filter(item => item.status === 'saved_pending_sync').length;
  const failed = Object.values(progress.items).filter(item => item.status === 'failed').length;
  const complete = synced === count;
  progress.status = complete ? 'completed' : interrupted ? 'checkpointed' : syncFailure ? 'sync_pending' : 'incomplete';
  progress.lastFinishedAt = clock().toISOString();
  await writeJSON(progressPath, progress);
  return { ...plan, status: progress.status, synced, pendingSync, failed,
    checkpoint: progress.checkpoint ?? null, progressPath };
  } finally { await runLock.close(); }
}
