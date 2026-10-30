import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, copyFile, rm, readdir, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runPipeline, retryStep, fatalTransition, cleanOwnedStages, quarantineStaleManualStages, prepareMorning, previousNightClamshellSleepTimes, collectionIncomplete, commandFailure, retryDue, technicalRetry, estimateNextArticleReserveMs, estimateSyncReserveMs, repeatedFailureRetryAfter } from '../src/pipeline/manager.mjs';
import { notificationAction, enqueueNotification } from '../src/pipeline/notifications.mjs';
import { runLease } from '../src/operations/control.mjs';
import { assertPipelineLease } from '../src/operations/lease-guard.mjs';
import { acquireFileLock } from '../src/operations/file-lock.mjs';
import { atomicJSON, readJSON, dueBatchDate, saveBatch, tokyoDay } from '../src/operations/batches.mjs';
import { evaluationIdentity, loadPipelineConfig } from '../src/pipeline/evaluate.mjs';
import { pipelineInput } from './fixtures/pipeline-input.mjs';
import { saveCodexReport, recoverReportRevisions, renderEvaluationMarkdown } from '../src/reports/report-store.mjs';
import { loadSyncRecords, verifyRemoteReports, unverifiedIds } from '../src/pipeline/sync.mjs';
import { syncRecordPayload } from '../src/cloudflare/sync-sql.mjs';
import { buildLaunchAgent, nextHourlyStart } from '../src/pipeline/launchd.mjs';
import { runCommand } from '../src/pipeline/command.mjs';
import childProcess from 'node:child_process';
import { trackDetachedProcessGroups } from '../src/acquisition/detached-process-groups.mjs';

const now = new Date('2026-10-17T14:00:00Z');
const sites = ['brain', 'note', 'tips'];
const urls = ['https://brain-market.com/u/test/a/article', 'https://note.com/test/n/article', 'https://tips.jp/u/test/a/article'];
async function setup(t, count = 3) {
  const cwd = await mkdtemp(join(tmpdir(), 'pipeline-manager-')); t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const dir of ['config', '.app-data/discovery', '.codex-runtime/pipeline', '.codex-runtime/cloudflare']) await mkdir(join(cwd, dir), { recursive: true });
  for (const file of ['pipeline.json', 'project-evaluation.json']) await copyFile(join('config', file), join(cwd, 'config', file));
  const items = Array.from({ length: count }, (_, i) => ({ site: sites[i % 3], url: urls[i % 3] + i, title: '架空資料', genre: 'AI', status: 'pending', firstSeenAt: now.toISOString(), currentNew: true }));
  const snapshot = { observedAt: now.toISOString(), sources: [], stale: {}, new: Object.fromEntries(sites.map(s => [s, items.filter(e => e.site === s)])), popular: Object.fromEntries(sites.map(s => [s, []])),
    coverage: Object.fromEntries(sites.flatMap(s => ['new', 'popular'].map(k => [`${s}_${k}`, { status: 'target_reached' }]))) };
  await atomicJSON(join(cwd, '.app-data/discovery/state.json'), { latest: snapshot });
  await atomicJSON(join(cwd, '.app-data/discovery/evaluation-queue.json'), { items });
  await saveBatch(snapshot, { baseDir: join(cwd, '.app-data') });
  const config = await loadPipelineConfig(cwd), calls = [], evaluated = [];
  const runner = async options => {
    const script = options.args[0].split('/').at(-1); calls.push(script);
    assert.ok(options.env.ARTICLE_PIPELINE_LEASE); assert.ok(options.env.PATH.startsWith(process.execPath.slice(0, process.execPath.lastIndexOf('/'))));
    if (script === 'stage-public-candidate.mjs') {
      assert.equal(options.args.at(-1), '--pipeline');
      const [, site, url] = options.args, articleId = createHash('sha256').update(`${site}\n${url}`).digest('hex');
      const dir = join(cwd, '.codex-runtime/staging', articleId); await mkdir(dir, { recursive: true });
      await atomicJSON(join(dir, 'article.json'), { status: 'staged', boundaryConfirmed: true, site, url, articleId,
        title: '架空資料', observedAt: now.toISOString(), coverage: 'scoped_visible_text', blocks: ['架空資料の無料部分'],
        priceLabels: ['¥1980'], imageCount: 0, images: [], pipelineRunId: options.env.ARTICLE_PIPELINE_RUN_ID });
    }
    if (script === 'sync-cloudflare.mjs') {
      const ids = options.args.slice(1).map(arg => arg.split('=')[1]);
      const records = await loadSyncRecords(ids, cwd), hashes = Object.fromEntries(records.map(r => [r.report.id, syncRecordPayload(r).fingerprint]));
      const manifestPath = join(cwd, '.codex-runtime/cloudflare/sync-manifest.json');
      const previous = await readJSON(manifestPath, {});
      await atomicJSON(manifestPath, { ...previous, ...hashes, _verified: { ...previous._verified, ...hashes } });
    }
    let stdout = '';
    if (script === 'verify-pipeline-sync.mjs') {
      const ids = options.args.slice(1).map(arg => arg.split('=')[1]);
      const records = await loadSyncRecords(ids, cwd);
      const fingerprints = Object.fromEntries(records.map(r => [r.report.id, syncRecordPayload(r).fingerprint]));
      stdout = JSON.stringify({ status: 'verified', count: ids.length, fingerprints });
    }
    return { code: 0, stdout, stderr: '', elapsedMs: 2 };
  };
  const evaluator = async ({ stagedPath }) => {
    const staged = await readJSON(stagedPath); evaluated.push(staged.url);
    const input = pipelineInput(evaluationIdentity(staged, { now }));
    const incoming = join(cwd, '.codex-runtime/incoming'); await mkdir(incoming, { recursive: true });
    const inputPath = join(incoming, `${input.id}.json`); await atomicJSON(inputPath, input);
    return { status: 'evaluated', id: input.id, inputPath, stagedPath, metrics: { usage: { input_tokens: 1000 }, elapsedMs: 50 } };
  };
  const saver = async ({ evaluation }) => {
    const input = await readJSON(evaluation.inputPath);
    const result = await saveCodexReport({ input, settings: await readJSON(join(cwd, 'config/project-evaluation.json')), baseDir: join(cwd, '.app-data') });
    await rm(evaluation.inputPath); await rm(join(evaluation.stagedPath, '..'), { recursive: true, force: true }); return result;
  };
  return { cwd, config, runner, evaluator, saver, calls, evaluated, items, clock: () => now, once: true };
}
test('有効リースは同じ所有者でも二重取得せず、期限切れの旧トークンを拒否する', async t => {
  const f = await setup(t), baseDir = join(f.cwd, '.app-data'), owner = f.config.workerOwner;
  const first = await runLease('acquire', { owner, baseDir, now, exclusive: true });
  assert.equal((await runLease('acquire', { owner, baseDir, now, exclusive: true })).acquired, false);
  const later = new Date(now.getTime() + 16 * 60_000);
  const next = await runLease('acquire', { owner, baseDir, now: later, exclusive: true });
  assert.notEqual(first.lease.leaseId, next.lease.leaseId);
  await assert.rejects(runLease('release', { owner, baseDir, now: later, leaseId: first.lease.leaseId }), /NOT_OWNED/);
  await assert.rejects(assertPipelineLease({ cwd: f.cwd, now: later.getTime(), env: { ARTICLE_PIPELINE_LEASE: JSON.stringify({ owner, leaseId: first.lease.leaseId }) } }), /NOT_OWNED/);
});
test('各工程は最大2回、利用枠・認証エラーと全体上限は即停止する', async () => {
  for (const [code, expected] of [['NETWORK_FAILED', 2], ['USAGE_LIMIT', 1], ['AUTHENTICATION', 1], ['PIPELINE_TIME_LIMIT', 1]]) {
    let n = 0; await assert.rejects(retryStep(async () => { n++; throw Error(code); }), new RegExp(code)); assert.equal(n, expected);
  }
});
test('同じ致命エラー3回で1回通知し、回復または別エラーで連続回数をリセットする', () => {
  let state; const notifications = [];
  for (let i = 0; i < 5; i++) { const r = fatalTransition(state, 'AUTHENTICATION', now); state = r.streak; notifications.push(r.notify); }
  assert.deepEqual(notifications, [false, false, true, false, false]);
  assert.equal(fatalTransition(state, null).streak, null);
  assert.equal(fatalTransition(state, 'USAGE_LIMIT').streak.count, 1);
});
test('3媒体を既存順序で保存し、最後に一括同期・照合する', async t => {
  const f = await setup(t); const result = await runPipeline(f);
  assert.equal(result.status, 'finished', JSON.stringify(result)); assert.equal(result.synced, 3);
  assert.deepEqual(result.articles.map(a => a.site), sites);
  assert.ok(result.steps.every(step => step.startedAt && step.endedAt && step.status !== 'running'), JSON.stringify(result.steps));
  assert.ok(result.articles.every(article => article.endedAt));
  assert.equal(f.calls.filter(c => c === 'stage-public-candidate.mjs').length, 3);
  assert.equal(f.calls.filter(c => c === 'verify-pipeline-sync.mjs').length, 1);
  assert.equal(f.calls.filter(c => c === 'sync-cloudflare.mjs').length, 1);
  assert.ok(f.calls.lastIndexOf('stage-public-candidate.mjs') < f.calls.indexOf('sync-cloudflare.mjs'));
  assert.deepEqual(await readdir(join(f.cwd, '.codex-runtime/staging')), []);
  assert.equal(await readJSON(join(f.cwd, '.app-data/operations/run-lease.json')), null);
});
test('排他リース取得後に残ったrunning記録を中断で閉じ、状態を次回へ引き継ぐ', async t => {
  const f = await setup(t, 1), runId = randomUUID(), startedAt = new Date(now.getTime() - 60_000).toISOString();
  const runs = join(f.cwd, '.codex-runtime/pipeline/runs'); await mkdir(runs, { recursive: true });
  const orphan = { version: 1, runId, startedAt, status: 'running', articles: [], steps: [] };
  await atomicJSON(join(runs, `${runId}.json`), orphan); await atomicJSON(join(f.cwd, '.codex-runtime/pipeline/latest-run.json'), orphan);
  const result = await runPipeline(f), saved = await readJSON(join(runs, `${runId}.json`));
  assert.equal(saved.status, 'interrupted'); assert.equal(saved.interruption.code, 'PROCESS_INTERRUPTED');
  assert.equal(saved.endedAt, now.toISOString()); assert.equal(saved.elapsedMs, 60_000);
  assert.deepEqual(result.interruptedRuns.map(run => run.runId), [runId]);
  assert.equal((await readJSON(join(f.cwd, '.codex-runtime/pipeline/latest-run.json'))).runId, result.runId);
});
test('中断したactive記事は理由付き保留になり、2回連続なら6時間後回しで他記事を処理する', async t => {
  const f = await setup(t, 2), target = f.items[0].url, runs = join(f.cwd, '.codex-runtime/pipeline/runs');
  await mkdir(runs, { recursive: true });
  const firstId = randomUUID(), activeId = randomUUID();
  const first = { version: 1, runId: firstId, startedAt: new Date(now.getTime() - 180_000).toISOString(),
    status: 'interrupted', articles: [{ site: 'brain', url: target, startedAt: new Date(now.getTime() - 170_000).toISOString(), steps: {} }] };
  const active = { version: 1, runId: activeId, startedAt: new Date(now.getTime() - 60_000).toISOString(),
    status: 'running', articles: [{ site: 'brain', url: target, startedAt: new Date(now.getTime() - 50_000).toISOString(), steps: {} }] };
  await atomicJSON(join(runs, `${firstId}.json`), first);
  await atomicJSON(join(runs, `${activeId}.json`), active);
  await atomicJSON(join(f.cwd, '.codex-runtime/pipeline/latest-run.json'), active);
  const articleId = createHash('sha256').update(`brain\n${target}`).digest('hex');
  await atomicJSON(join(f.cwd, '.codex-runtime/pipeline/state.json'), { version: 1, pendingSync: {}, ownedRuns: [],
    deferredSaves: {}, active: { site: 'brain', url: target, articleId, runId: activeId, phase: 'stage' } });

  const result = await runPipeline(f), saved = await readJSON(join(runs, `${activeId}.json`));
  const queue = await readJSON(join(f.cwd, '.app-data/discovery/evaluation-queue.json'));
  const held = queue.items.find(item => item.url === target);
  assert.equal(saved.articles[0].status, 'held');
  assert.equal(saved.articles[0].holdReason, '前回の実行中断');
  assert.equal(held.processingBlocker.evidence, 'RUN:PROCESS_INTERRUPTED');
  assert.equal(held.processingBlocker.failureCount, 2);
  assert.equal(Date.parse(held.processingBlocker.retryAfter) - now.getTime(), 6 * 3600_000);
  assert.equal(result.interruptedArticleHold.reason, '前回の実行中断');
  assert.equal(result.synced, 1);
  assert.equal(result.articles.some(article => article.url === target), false);
  assert.ok(result.articles.some(article => article.url === f.items[1].url && article.status === 'synced'));
});
test('PULL失敗を記録して候補評価を続け、最後に現在の候補一覧を同期する', async t => {
  const f = await setup(t, 1); const runner = async options => {
    if (options.args[0].endsWith('/pull-review-decisions.mjs')) {
      f.calls.push('pull-review-decisions.mjs'); return { code: 1, stdout: '', stderr: 'D1_COMMAND_FAILED:REMOTE_COMMAND', elapsedMs: 2 };
    }
    return f.runner(options);
  };
  const result = await runPipeline({ ...f, runner });
  assert.equal(result.failure, undefined); assert.equal(result.pullFailure, 'D1_REMOTE_COMMAND');
  assert.equal(result.articles.length, 1); assert.equal(result.synced, 1);
  assert.equal(result.syncBatch.status, 'synced'); assert.equal(result.syncBatch.count, 1);
  assert.equal(f.calls.filter(call => call === 'stage-public-candidate.mjs').length, 1);
  assert.equal(f.calls.filter(call => call === 'sync-cloudflare.mjs').length, 1);
  assert.ok(result.steps.some(step => step.step === 'SYNC'));
});
test('7〜22時は評価待ち・未同期が空ならrunnerもモデルも起動しない', async t => {
  const f = await setup(t, 0), daytime = new Date('2026-10-20T02:00:00Z');
  f.once = false; f.clock = () => daytime;
  await atomicJSON(join(f.cwd, '.codex-runtime/pipeline/schedule.json'), { enabledFrom: '2026-10-19T00:00:00Z' });
  const result = await runPipeline(f);
  assert.equal(result.status, 'skipped'); assert.equal(result.reason, 'DAYTIME_IDLE');
  assert.equal(result.pendingCount, 0); assert.equal(result.pendingSyncCount, 0);
  assert.deepEqual(f.calls, []); assert.deepEqual(f.evaluated, []);
  assert.equal((await runLease('status', { baseDir: join(f.cwd, '.app-data'), now: daytime })).lease, null);
});
test('日中にpendingがあれば通常処理して評価・同期する', async t => {
  const f = await setup(t, 1); f.once = false; f.clock = () => new Date('2026-10-20T02:00:00Z');
  await atomicJSON(join(f.cwd, '.codex-runtime/pipeline/schedule.json'), { enabledFrom: '2026-10-19T00:00:00Z' });
  const result = await runPipeline(f);
  assert.equal(result.articles.filter(article => article.status === 'synced').length, 1);
  assert.equal(f.evaluated.length, 1); assert.ok(f.calls.includes('pull-review-decisions.mjs'));
});
test('日中はpendingSyncだけでも通常処理し、再評価せず同期する', async t => {
  const f = await setup(t, 1), first = await runPipeline(f), id = first.articles[0].id;
  f.calls.length = 0; f.once = false; f.clock = () => new Date('2026-10-20T02:00:00Z');
  await atomicJSON(join(f.cwd, '.codex-runtime/pipeline/schedule.json'), { enabledFrom: '2026-10-19T00:00:00Z' });
  const statePath = join(f.cwd, '.codex-runtime/pipeline/state.json'), state = await readJSON(statePath);
  state.pendingSync[id] = { site: sites[0], url: urls[0] + '0' }; await atomicJSON(statePath, state);
  const result = await runPipeline(f);
  assert.equal(result.synced, 1); assert.equal(f.evaluated.length, 1);
  assert.equal(f.calls.filter(call => call === 'stage-public-candidate.mjs').length, 0);
  assert.ok(f.calls.includes('sync-cloudflare.mjs'));
  assert.ok(f.calls.indexOf('sync-cloudflare.mjs') < f.calls.indexOf('pull-review-decisions.mjs'));
});
test('23時と6時は空キューでも通常処理し、6時起動の最初の工程より前に朝報告を作る', async t => {
  for (const at of [new Date('2026-10-20T14:00:00Z'), new Date('2026-10-20T21:00:00Z')]) {
    const f = await setup(t, 0); f.once = false; f.clock = () => at;
    await atomicJSON(join(f.cwd, '.codex-runtime/pipeline/schedule.json'), { enabledFrom: '2026-10-19T00:00:00Z' });
    const runner = async options => {
      if (at.getUTCHours() === 21) {
        const receipt = await readJSON(join(f.cwd, '.codex-runtime/pipeline/morning', `${tokyoDay(at)}.json`));
        assert.ok(receipt, '朝報告はCOLLECT/PULL等より先に作成される');
        assert.ok(Date.parse(receipt.preparedAt) < Date.parse(`${tokyoDay(at)}T06:10:00+09:00`));
      }
      return f.runner(options);
    };
    const result = await runPipeline({ ...f, runner });
    assert.ok(f.calls.includes('pull-review-decisions.mjs'));
    if (at.getUTCHours() === 14) assert.equal(result.reason, undefined);
  }
});
test('記事上限でcheckpointとし、未評価があればfinishしない', async t => {
  const f = await setup(t, 5); const result = await runPipeline({ ...f, maxArticles: 2 });
  assert.equal(result.status, 'checkpoint'); assert.equal(result.articles.length, 2);
  assert.ok((await readJSON(join(f.cwd, '.app-data/operations/execution.json'))).active);
});
test('同期失敗の次回起動では再採点せず、保存済みデータの同期・内容照合から再開する', async t => {
  const f = await setup(t, 1); let syncCalls = 0;
  const fail = async options => options.args[0].endsWith('/sync-cloudflare.mjs')
    ? (syncCalls++, { code: 1, stdout: '', stderr: '', elapsedMs: 1 }) : f.runner(options);
  const first = await runPipeline({ ...f, runner: fail }); assert.equal(first.synced, 0); assert.equal(syncCalls, 2);
  assert.equal(Object.keys((await readJSON(join(f.cwd, '.codex-runtime/pipeline/state.json'))).pendingSync).length, 1);
  const second = await runPipeline(f); assert.equal(second.synced, 1); assert.equal(f.evaluated.length, 1);
});
test('利用枠エラーでは次の記事を採点せず理由を残し、通知は3起動目だけ発行する', async t => {
  const f = await setup(t); let calls = 0;
  for (let i = 0; i < 4; i++) {
    const result = await runPipeline({ ...f, evaluator: async () => { calls++; throw Error('USAGE_LIMIT'); } });
    assert.equal(result.failure, 'USAGE_LIMIT'); assert.equal(result.articles.length, 1);
    assert.equal(result.articles[0].evaluationAttempts[0].observedAt, now.toISOString());
  }
  assert.equal(calls, 4); const messages = await notificationAction('claim', { cwd: f.cwd });
  assert.equal(messages.delivery.filter(m => m.kind === 'fatal').length, 1);
  assert.equal((await readJSON(join(f.cwd, '.app-data/discovery/evaluation-queue.json'))).items[0].processingBlocker.code, 'usage_limit');
});
test('管理処理の全体時間上限で子工程を中止し、リースと自分のステージを解放する', async t => {
  const f = await setup(t); f.config.maxRunMs = 50;
  const runner = async options => {
    if (options.args[0].endsWith('/pull-review-decisions.mjs')) return new Promise(resolve => options.signal.addEventListener('abort', () => resolve({ aborted: true }), { once: true }));
    return f.runner(options);
  };
  const result = await runPipeline({ ...f, runner }); assert.equal(result.failure, 'PIPELINE_TIME_LIMIT');
  assert.equal(await readJSON(join(f.cwd, '.app-data/operations/run-lease.json')), null);
});
test('新しい手動stagingは保持して容量停止し、所有記録のある一時本文だけ削除する', async t => {
  const f = await setup(t, 1), root = join(f.cwd, '.codex-runtime/staging'), manual = join(root, 'a'.repeat(64));
  await mkdir(manual, { recursive: true }); await atomicJSON(join(manual, 'article.json'), { blocks: ['手動'], stagedAt: now.toISOString() });
  const mine = randomUUID(), work = join(root, '.' + 'b'.repeat(64) + '-abc'); await mkdir(work);
  await atomicJSON(join(work, '.pipeline-owner.json'), { pipelineRunId: mine });
  await cleanOwnedStages(f.cwd, [mine]); assert.deepEqual(await readdir(root), ['a'.repeat(64)]);
  const result = await runPipeline(f); assert.equal(result.failure, 'STAGING_CAPACITY');
  const second = await runPipeline(f); assert.equal(second.failure, 'STAGING_CAPACITY');
  assert.ok(await readJSON(join(manual, 'article.json')));
  const notices = await notificationAction('claim', { cwd: f.cwd });
  const fatal = notices.delivery.filter(row => row.kind === 'fatal');
  assert.equal(fatal.length, 1); assert.match(fatal[0].body, /処理停止：staging容量エラー：STAGING_CAPACITYが2起動連続/);
});
test('24時間以上経過した実行IDなしstagingを退避して、次の記事処理を続ける', async t => {
  const f = await setup(t, 1), root = join(f.cwd, '.codex-runtime/staging'), manual = join(root, 'a'.repeat(64));
  await mkdir(manual, { recursive: true });
  const stagedAt = new Date(now.getTime() - 25 * 3600_000);
  await atomicJSON(join(manual, 'article.json'), { blocks: ['手動'], stagedAt: stagedAt.toISOString() });
  await utimes(join(manual, 'article.json'), stagedAt, stagedAt);
  const result = await runPipeline(f);
  assert.equal(result.synced, 1, JSON.stringify(result));
  assert.equal(await readJSON(join(manual, 'article.json')), null);
  const quarantined = await readdir(join(f.cwd, '.codex-runtime/staging-quarantine'));
  assert.equal(quarantined.length, 1);
  assert.deepEqual((await readJSON(join(f.cwd, '.codex-runtime/staging-quarantine', quarantined[0], 'article.json'))).blocks, ['手動']);
  assert.deepEqual(await readdir(root), []);
});
test('古い手動stagingも実行中ロックがある場合は退避しない', async t => {
  const f = await setup(t, 0), root = join(f.cwd, '.codex-runtime/staging'), name = 'a'.repeat(64);
  const manual = join(root, name); await mkdir(manual, { recursive: true });
  const stagedAt = new Date(now.getTime() - 25 * 3600_000);
  await atomicJSON(join(manual, 'article.json'), { stagedAt: stagedAt.toISOString() });
  await utimes(join(manual, 'article.json'), stagedAt, stagedAt);
  await mkdir(join(root, `.${name}.lock`));
  assert.deepEqual(await quarantineStaleManualStages(f.cwd, now), []);
  assert.ok(await readJSON(join(manual, 'article.json')));
});
test('6時前は作成せず、6時以降は日付ごと1回、未取得バッチを未取得と報告する', async t => {
  const f = await setup(t);
  assert.equal((await prepareMorning({ cwd: f.cwd, now: new Date('2026-10-18T20:59:00Z') })).status, 'before_06');
  const morning = new Date('2026-10-20T21:00:00Z');
  await atomicJSON(join(f.cwd, '.codex-runtime/pipeline/schedule.json'), { enabledFrom: '2026-10-18T00:00:00Z' });
  await atomicJSON(join(f.cwd, '.codex-runtime/pipeline/latest-run.json'), { startedAt: '2026-10-20T12:00:00Z', endedAt: '2026-10-20T12:01:00Z' });
  await atomicJSON(join(f.cwd, '.codex-runtime/pipeline/state.json'), { fatal: { code: 'STAGING_CAPACITY', count: 13 } });
  const pmsetLog = [
    "2026-10-20 21:48:03 +0900 Sleep Entering Sleep state due to 'Clamshell Sleep':TCPKeepAlive=active",
    "2026-10-20 22:05:00 +0900 Sleep Entering Sleep state due to 'Idle Sleep':TCPKeepAlive=active",
    "2026-10-21 06:01:00 +0900 Sleep Entering Sleep state due to 'Clamshell Sleep':TCPKeepAlive=active",
  ].join('\n');
  assert.equal((await prepareMorning({ cwd: f.cwd, now: morning, sleepLogReader: async () => pmsetLog })).status, 'prepared');
  assert.equal((await prepareMorning({ cwd: f.cwd, now: morning })).status, 'already_prepared');
  const result = await notificationAction('claim', { cwd: f.cwd });
  assert.equal(result.delivery.length, 1); assert.match(result.delivery[0].body, /2026-10-20（未取得）/);
  assert.match(result.delivery[0].body, /取得失敗・未確認/);
  assert.match(result.delivery[0].body, /実行監視：異常/);
  assert.match(result.delivery[0].body, /3時間以上空いています/);
  assert.match(result.delivery[0].body, /処理停止：STAGING_CAPACITY が13起動連続/);
  assert.match(result.delivery[0].body, /実行監視：異常[\s\S]*ふたが閉じられてスリープ（21:48）/);
});
test('Clamshell Sleepの時刻だけを前日18時から朝報告時刻まで抽出する', () => {
  const log = [
    "2026-10-26 17:59:59 +0900 Sleep Entering Sleep state due to 'Clamshell Sleep'",
    "2026-10-26 22:12:04 +0900 Sleep Entering Sleep state due to 'Clamshell Sleep'",
    "2026-10-27 00:30:00 +0900 Sleep Entering Sleep state due to 'Clamshell Sleep'",
    "2026-10-27 06:01:00 +0900 Sleep Entering Sleep state due to 'Clamshell Sleep'",
  ].join('\n');
  assert.deepEqual(previousNightClamshellSleepTimes(log, { day: '2026-10-27', through: new Date('2026-10-26T21:00:00Z') }), ['22:12', '00:30']);
});
test('通知を同時にclaimしても二重配送せず、実際の配信確認なしにsentにしない', async t => {
  const f = await setup(t); await enqueueNotification({ cwd: f.cwd, id: 'test', kind: 'fatal', body: '架空の通知' });
  const claims = await Promise.all([1, 2, 3].map(() => notificationAction('claim', { cwd: f.cwd })));
  assert.equal(claims.reduce((n, c) => n + c.delivery.length, 0), 1);
  const message = claims.flatMap(c => c.delivery)[0], options = { cwd: f.cwd, id: message.id, claimId: message.claimId, bodySha: message.bodySha };
  await assert.rejects(notificationAction('sent', options), /DELIVERY_CONFIRMATION_REQUIRED/);
  assert.equal((await notificationAction('claim', { cwd: f.cwd, now: new Date('2030-01-01') })).delivery.length, 0);
  await assert.rejects(notificationAction('retry', options), /NOT_DELIVERED_CONFIRMATION_REQUIRED/);
  await notificationAction('sent', { ...options, confirmedDelivered: true });
  await notificationAction('sent', { ...options, confirmedDelivered: true });
  assert.equal((await notificationAction('peek', { cwd: f.cwd })).claimed.length, 0);
});
test('明示的な未配信確認だけが通知の再送を許可する', async t => {
  const f = await setup(t); await enqueueNotification({ cwd: f.cwd, id: 'test', kind: 'morning', body: '架空の通知' });
  const message = (await notificationAction('claim', { cwd: f.cwd })).delivery[0];
  await notificationAction('retry', { cwd: f.cwd, id: message.id, claimId: message.claimId, bodySha: message.bodySha, confirmedNotDelivered: true });
  assert.equal((await notificationAction('claim', { cwd: f.cwd })).delivery.length, 1);
});
test('D1の4要素の内容指紋を照合し、IDが同じでも本文変更を拒否する', async t => {
  const f = await setup(t, 1); const run = await runPipeline(f), id = run.articles[0].id;
  const [record] = await loadSyncRecords([id], f.cwd), payload = syncRecordPayload(record);
  const row = { id, summary_json: payload.summaryJson, report_json: payload.reportJson,
    evaluation_md: record.evaluationMarkdown, writing_note_md: record.writingNoteMarkdown };
  const good = await verifyRemoteReports({ ids: [id], cwd: f.cwd, execute: async () => [row] });
  assert.equal(good.fingerprints[id], run.articles[0].fingerprint);
  await assert.rejects(verifyRemoteReports({ ids: [id], cwd: f.cwd, execute: async () => [{ ...row, evaluation_md: '改変' }] }), /MISMATCH/);
  assert.deepEqual(await unverifiedIds([id], { _verified: { [id]: 'a'.repeat(64) } }, f.cwd), [id]);
});
test('pipelineのlaunchdは毎時0分に起動し、開始日時は次の正時になる', () => {
  const plist = buildLaunchAgent({ cwd: '/tmp/a&b', node: '/tmp/node', path: '/tmp:/bin' });
  assert.match(plist, /<key>StartCalendarInterval<\/key><dict><key>Minute<\/key><integer>0<\/integer><\/dict>/);
  assert.match(plist, /a&amp;b/); assert.match(plist, /<key>KeepAlive<\/key><false\/>/);
  assert.equal(nextHourlyStart(new Date('2026-10-20T13:42:12.000Z')), '2026-10-20T14:00:00.000Z');
  assert.equal(nextHourlyStart(new Date('2026-10-20T14:00:00.000Z')), '2026-10-20T15:00:00.000Z');
});
test('開始前の定期起動はモデル・収集・D1に触れず、手動1回だけは検証できる', async t => {
  const f = await setup(t); const result = await runPipeline({ ...f, once: false });
  assert.equal(result.reason, 'NOT_ENABLED_YET'); assert.deepEqual(f.calls, []);
});
test('クラッシュした短期ロックは死んだPIDだけ回復し、生存中・不明のロックは保持する', async t => {
  const f = await setup(t), path = join(f.cwd, 'test.lock');
  await writeFile(path, JSON.stringify({ pid: 2147483647 }));
  const lock = await acquireFileLock(path, 'BUSY');
  await assert.rejects(acquireFileLock(path, 'BUSY'), /BUSY/); await lock.close();
  await writeFile(path, 'malformed'); await assert.rejects(acquireFileLock(path, 'BUSY'), /BUSY/);
});
test('AbortSignalで実行中の子プロセスを終了できる', async () => {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 100);
  const result = await runCommand({ executable: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], timeoutMs: 5000, signal: controller.signal });
  clearTimeout(timer); assert.equal(result.aborted, true); assert.ok(result.elapsedMs < 3000);
});
test('タイムアウト時にラッパーが別プロセスグループのブラウザー子孫を終了し、stdio待ちを残さない', async () => {
  const marker = join(tmpdir(), `pipeline-browser-child-${randomUUID()}`);
  const script = `const {spawn}=require('node:child_process');
    const marker=${JSON.stringify(marker)};
    const child=spawn(process.execPath,['-e',\"process.on('SIGTERM',()=>{require('node:fs').writeFileSync(\"+JSON.stringify(marker)+\",'stopped');process.exit(0)});setInterval(()=>{},1000)\"],{detached:true,stdio:['ignore','inherit','inherit']});
    process.on('SIGTERM',()=>{try{process.kill(-child.pid,'SIGTERM')}catch{};child.once('close',()=>process.exit(143))});
    setInterval(()=>{},1000);`;
  try {
    const result = await runCommand({ executable: process.execPath, args: ['-e', script], timeoutMs: 1_200,
      terminationGraceMs: 1500 });
    assert.equal(result.timedOut, true);
    assert.equal(await readFile(marker, 'utf8'), 'stopped');
    assert.ok(result.elapsedMs < 3500);
  } finally { await rm(marker, { force: true }); }
});
test('ブラウザーの別プロセスグループを追跡してSIGTERMで全体を終了できる', async () => {
  const tracker = trackDetachedProcessGroups(childProcess);
  try {
    const child = childProcess.spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'],
      { detached: true, stdio: 'ignore' });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    assert.ok(tracker.pids.has(child.pid));
    const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    tracker.kill('SIGTERM');
    assert.equal((await closed).signal, 'SIGTERM');
  } finally {
    tracker.kill('SIGKILL');
    tracker.restore();
  }
});
test('収集漏れを再開し、不完全バッチだけrepairする。完了バッチは再取得しない', async t => {
  for (const mode of ['missing', 'incomplete', 'complete']) {
    const f = await setup(t, 1), batchPath = join(f.cwd, '.app-data/discovery/batches', `${dueBatchDate(now)}.json`);
    if (mode === 'missing') { await rm(batchPath); await rm(join(f.cwd, '.app-data/discovery/state.json')); }
    if (mode === 'incomplete') { const batch = await readJSON(batchPath); batch.coverage.note_new.status = 'unavailable'; await atomicJSON(batchPath, batch); }
    const args = [];
    await runPipeline({ ...f, runner: async options => { if (options.args[0].endsWith('/collect-candidates.mjs')) args.push(options.args); return f.runner(options); } });
    assert.equal(args.length, mode === 'complete' ? 0 : 1);
    if (args.length) { assert.ok(args[0].includes(`--batch-date=${dueBatchDate(now)}`)); assert.equal(args[0].includes('--repair'), mode === 'incomplete'); }
  }
  assert.equal(collectionIncomplete({ coverage: {} }), true);
});
test('保存工程で中断した場合、次回は記録済みの評価JSONを使い再採点しない', async t => {
  const f = await setup(t, 1);
  const first = await runPipeline({ ...f, saver: async () => { throw Error('SAVE_FAILED'); } });
  assert.equal(first.articles[0].failure.code, 'SAVE_FAILED');
  assert.equal(Object.values((await readJSON(join(f.cwd, '.codex-runtime/pipeline/state.json'))).deferredSaves)[0].phase, 'save');
  const second = await runPipeline(f); assert.equal(second.synced, 1); assert.equal(f.evaluated.length, 1);
});
test('有効リースがあれば管理処理の二重起動は何も処理せず終了する', async t => {
  const f = await setup(t);
  await runLease('acquire', { owner: f.config.workerOwner, exclusive: true, baseDir: join(f.cwd, '.app-data'), now });
  const result = await runPipeline(f); assert.equal(result.reason, 'OTHER_RUN_ACTIVE'); assert.deepEqual(f.calls, []);
});
test('一括同期が2回失敗したら全保存済み記事を同期待ちに残し、次回は再採点しない', async t => {
  const f = await setup(t, 3); let failedId;
  const runner = async options => {
    if (options.args[0].endsWith('/sync-cloudflare.mjs')) {
      const id = options.args[1].split('=')[1]; failedId ??= id;
      if (id === failedId) return { code: 1, stdout: '', stderr: '', elapsedMs: 1 };
    }
    return f.runner(options);
  };
  const result = await runPipeline({ ...f, runner });
  assert.equal(result.articles.length, 3); assert.equal(result.synced, 0);
  assert.equal(Object.keys((await readJSON(join(f.cwd, '.codex-runtime/pipeline/state.json'))).pendingSync).length, 3);
  assert.equal(result.failure, 'SYNC_FAILED');
  const resumed = await runPipeline(f); assert.equal(resumed.synced, 3); assert.equal(f.evaluated.length, 3);
});
test('次回起動では処理上限を超える既存の同期待ちも全件同期・照合する', async t => {
  const f = await setup(t, 2); let canSync = false, tick = 0;
  f.clock = () => new Date(now.getTime() + tick++ * 1000);
  const runner = async options => options.args[0].endsWith('/sync-cloudflare.mjs') && !canSync
    ? { code: 1, stdout: '', stderr: '', elapsedMs: 1 } : f.runner(options);
  const first = await runPipeline({ ...f, runner, maxArticles: 2 }); assert.equal(first.synced, 0);
  const receipts = (await readJSON(join(f.cwd, '.codex-runtime/pipeline/state.json'))).pendingSync;
  assert.equal(Object.keys(receipts).length, 2);
  assert.ok(Object.values(receipts).every(receipt => receipt.elapsedMs > 0));
  canSync = true; const groups = [];
  const second = await runPipeline({ ...f, maxArticles: 1, runner: async options => {
    if (options.args[0].endsWith('/sync-cloudflare.mjs')) groups.push(options.args.slice(1));
    return runner(options);
  } });
  assert.equal(second.synced, 2); assert.equal(second.syncBatch.count, 2);
  assert.equal(groups.length, 2); assert.equal(groups[0].length, 2); assert.equal(groups[1].length, 0);
  assert.equal(f.evaluated.length, 2);
  assert.ok(second.articles.every(article => ['stageMs', 'evaluateMs', 'saveMs'].every(key =>
    Object.hasOwn(article.steps, key))));
  for (const article of second.articles) {
    const receipt = receipts[article.id];
    assert.equal(article.elapsedMs, receipt.elapsedMs + article.steps.syncMs + article.steps.verifyMs);
  }
});
test('D1の実エラーは安全なコードに限定して記録し、DNSと内容不一致を区別する', () => {
  for (const [stderr, expected] of [['Error: D1_COMMAND_FAILED:DNS', 'D1_DNS'], ['Error: D1_COMMAND_FAILED:AUTHENTICATION', 'AUTHENTICATION'],
    ['Error: D1_READBACK_MISMATCH:private-id', 'D1_READBACK_MISMATCH'], ['an arbitrary long error with private data', 'SYNC_FAILED']])
    assert.equal(commandFailure({ stderr }, 'SYNC'), expected);
});
test('Wrangler OAuth失効のstderr診断をrun記録に残し、朝報告と通知にlogin手順を出す', async t => {
  const f = await setup(t, 1);
  const safeTail = 'Please run npx wrangler login. CLOUDFLARE_API_TOKEN=[REDACTED]';
  const runner = async options => options.args[0].endsWith('/sync-cloudflare.mjs')
    ? { code: 1, stdout: '', stderr: JSON.stringify({ code: 'D1_COMMAND_FAILED:AUTHENTICATION',
      diagnostics: { wranglerStderrTail: safeTail } }), elapsedMs: 1 }
    : f.runner(options);
  let result;
  for (let i = 0; i < 3; i++) result = await runPipeline({ ...f, runner });
  assert.equal(result.failure, 'AUTHENTICATION');
  const run = await readJSON(join(f.cwd, '.codex-runtime/pipeline/latest-run.json'));
  const syncFailure = run.steps.findLast(step => step.step === 'SYNC' && step.status === 'failed');
  assert.equal(syncFailure.failureCode, 'AUTHENTICATION');
  assert.equal(syncFailure.diagnostics.wranglerStderrTail, safeTail);
  const state = await readJSON(join(f.cwd, '.codex-runtime/pipeline/state.json'));
  assert.equal(state.fatal.failureSource, 'D1_SYNC');

  const morningAt = new Date('2026-10-18T21:00:00Z');
  assert.equal((await prepareMorning({ cwd: f.cwd, now: morningAt, sleepLogReader: async () => '' })).status, 'prepared');
  const morning = await readFile(join(f.cwd, '.codex-runtime/pipeline/morning/2026-10-19.md'), 'utf8');
  assert.match(morning, /npx wrangler login が必要です/);
  const notifications = await notificationAction('claim', { cwd: f.cwd, now: morningAt });
  const fatal = notifications.delivery.find(message => message.kind === 'fatal');
  assert.match(fatal.body, /npx wrangler login が必要です/);
});
test('評価を再試行した場合、失敗した呼び出しと成功した呼び出しの使用量を両方残す', async t => {
  const f = await setup(t, 1); let calls = 0;
  const result = await runPipeline({ ...f, evaluator: async options => {
    calls++; if (calls === 1) throw Object.assign(Error('EVALUATION_FAILED'), { metrics: { usage: { input_tokens: 111 }, elapsedMs: 10 } });
    return f.evaluator(options);
  } });
  assert.equal(result.synced, 1); assert.deepEqual(result.articles[0].evaluationAttempts.map(a => a.usage.input_tokens), [111, 1000]);
  assert.ok(result.articles[0].evaluationAttempts.every(attempt => attempt.observedAt === now.toISOString()));
});
test('死んだPIDのロックを複数プロセスが同時回復しても取得者は1プロセスだけになる', async t => {
  const f = await setup(t), path = join(f.cwd, 'recover.lock');
  await writeFile(path, JSON.stringify({ pid: 2147483647 }));
  const module = new URL('../src/operations/file-lock.mjs', import.meta.url).href;
  const code = `import {acquireFileLock} from ${JSON.stringify(module)};
    try { const lock=await acquireFileLock(process.argv[1],'BUSY'); console.log('acquired');
      await new Promise(r=>setTimeout(r,1000)); await lock.close(); }
    catch(error) { if(error.message!=='BUSY') throw error; console.log('busy'); }`;
  const results = await Promise.all(Array.from({ length: 8 }, () => runCommand({ executable: process.execPath,
    args: ['--input-type=module', '-e', code, path], timeoutMs: 5000 })));
  assert.equal(results.filter(r => r.stdout.trim() === 'acquired').length, 1);
  assert.ok(results.every(r => r.code === 0));
});
test('起動時に保存の再開が失敗しても評価JSONを保持し、別の記事を続ける', async t => {
  const f = await setup(t, 3);
  await runPipeline({ ...f, maxArticles: 1, saver: async () => { throw Error('SAVE_FAILED'); } });
  const original = f.items[0].url;
  const result = await runPipeline({ ...f, saver: async options => {
    const input = await readJSON(options.evaluation.inputPath);
    if (input.article.url === original) throw Error('REPORT_REVISION_IN_PROGRESS');
    return f.saver(options);
  } });
  assert.equal(result.synced, 2); assert.equal(result.articles[0].resumedSave, true);
  const deferred = Object.values((await readJSON(join(f.cwd, '.codex-runtime/pipeline/state.json'))).deferredSaves);
  assert.equal(deferred.length, 1); assert.equal(deferred[0].url, original);
});
test('stage初回の強制終了で残った自分のロックを除き、2回目も実際に読取を試す', async t => {
  const f = await setup(t, 1); let attempts = 0;
  const result = await runPipeline({ ...f, runner: async options => {
    if (options.args[0].endsWith('/stage-public-candidate.mjs')) {
      attempts++; const [, site, url] = options.args, hash = createHash('sha256').update(`${site}\n${url}`).digest('hex');
      const lock = join(f.cwd, '.codex-runtime/staging', `.${hash}.lock`);
      if (attempts === 1) {
        await mkdir(lock, { recursive: true }); await atomicJSON(join(lock, 'owner.json'), { pipelineRunId: options.env.ARTICLE_PIPELINE_RUN_ID });
        return { code: null, stdout: '', stderr: '', timedOut: true, elapsedMs: 1 };
      }
      await assert.rejects(readFile(join(lock, 'owner.json')), { code: 'ENOENT' });
    }
    return f.runner(options);
  } });
  assert.equal(attempts, 2); assert.equal(result.synced, 1); assert.equal(result.articles[0].stageAttempts[0].code, 'STAGE_TIMEOUT');
});
test('保存中断の三ファイルを、JSON確定前は旧版へ戻し確定後は新版へ揃える。人の編集は上書きしない', async t => {
  for (const mode of ['before_json', 'after_json', 'human_edit']) {
    const f = await setup(t, 1); const run = await runPipeline(f), id = run.articles[0].id;
    const base = join(f.cwd, '.app-data'), oldPath = join(base, 'reports', `${id}.json`), oldJSON = await readFile(oldPath, 'utf8');
    const oldReport = JSON.parse(oldJSON), nextReport = { ...oldReport, summary: '回復テストの新版要約' }, nextJSON = JSON.stringify(nextReport, null, 2) + '\n';
    const dir = join(base, 'report-revisions', id, randomUUID()); await mkdir(dir, { recursive: true });
    const pairs = [['report.json', oldJSON, nextJSON], ['evaluation.md', renderEvaluationMarkdown(oldReport), renderEvaluationMarkdown(nextReport)],
      ['writing-note.md', oldReport.writingReferenceMarkdown.trim() + '\n', nextReport.writingReferenceMarkdown.trim() + '\n']];
    for (const [name, old, next] of pairs) { await writeFile(join(dir, name), old); await writeFile(join(dir, `next-${name}`), next); }
    await atomicJSON(join(dir, 'revision.json'), { status: 'prepared', reportId: id, expectedSha256: createHash('sha256').update(oldJSON).digest('hex'),
      sha256: createHash('sha256').update(nextJSON).digest('hex'), revisedAt: now.toISOString() });
    await writeFile(join(base, 'evaluation-reports', `${id}.md`), mode === 'human_edit' ? '本人の追記' : renderEvaluationMarkdown(nextReport));
    if (mode === 'after_json') await writeFile(oldPath, nextJSON);
    await mkdir(join(base, 'report-revision-locks'), { recursive: true });
    await writeFile(join(base, 'report-revision-locks', `${id}.lock`), JSON.stringify({ pid: 2147483647 }));
    const result = await recoverReportRevisions(base);
    assert.equal(result[0].status, mode === 'human_edit' ? 'recovery_required' : 'recovered');
    assert.equal(await readFile(join(base, 'evaluation-reports', `${id}.md`), 'utf8'), mode === 'human_edit' ? '本人の追記'
      : renderEvaluationMarkdown(mode === 'after_json' ? nextReport : oldReport));
    if (mode !== 'human_edit') assert.equal((await readdir(join(base, 'report-revision-locks'))).length, 0);
  }
});
test('各媒体に複数候補があっても、起動内の選択順をBrain→note→Tipsで交互に保つ', async t => {
  const f = await setup(t, 6); const result = await runPipeline({ ...f, stopAfterSynced: 5 });
  assert.equal(result.completedAndSynced, 5);
  assert.deepEqual(result.articles.map(a => a.site), ['brain', 'note', 'tips', 'brain', 'note']);
});
test('完成要件を満たさない保存入力を恒久的に再送せず、次の起動で読取・評価からやり直す', async t => {
  const f = await setup(t, 1);
  const first = await runPipeline({ ...f, saver: async () => { throw Error('REVISION_MUST_COMPLETE_PUBLIC_READING'); } });
  assert.equal(first.articles[0].failure.code, 'REVISION_MUST_COMPLETE_PUBLIC_READING');
  assert.deepEqual((await readJSON(join(f.cwd, '.codex-runtime/pipeline/state.json'))).deferredSaves, {});
  assert.deepEqual(await readdir(join(f.cwd, '.codex-runtime/incoming')), []);
  const second = await runPipeline(f); assert.equal(second.synced, 1); assert.equal(f.evaluated.length, 2);
});

test('STAGING_CAPACITYは2回連続、その他の異常は3回連続で一度通知する',()=>{
 let capacityState; const capacityNotices=[];
 for(let i=0;i<3;i++){const result=fatalTransition(capacityState,'STAGING_CAPACITY',now);capacityState=result.streak;capacityNotices.push(result.notify)}
 assert.deepEqual(capacityNotices,[false,true,false]);
 for(const code of ['PIPELINE_STATE_INVALID','D1_REMOTE_COMMAND','COLLECT_FAILED']){
  let state;const notices=[];for(let i=0;i<4;i++){const result=fatalTransition(state,code,now);state=result.streak;notices.push(result.notify)}
  assert.deepEqual(notices,[false,false,true,false]);
 }
 assert.equal(fatalTransition(null,'PIPELINE_TIME_LIMIT').streak,null);
});
test('一括同期失敗が3起動続いたら通知し、保存済み記事を再採点しない',async t=>{
 const f=await setup(t,3);let failId;
 const runner=async options=>{
  if(options.args[0].endsWith('/sync-cloudflare.mjs')){const id=options.args[1];failId??=id;if(id===failId)return{code:1,stdout:'',stderr:'',elapsedMs:1};}
  return f.runner(options);
 };
 const results=[];for(let i=0;i<3;i++)results.push(await runPipeline({...f,runner}));
 assert.equal(results[0].synced,0);assert.equal(f.evaluated.length,3);
 const claimed=await notificationAction('claim',{cwd:f.cwd});const fatal=claimed.delivery.filter(row=>row.kind==='fatal');
 assert.equal(fatal.length,1);assert.match(fatal[0].body,/SYNC_FAILEDが3起動連続/);
});

test('保存の再開時に古い評価JSONと判明した場合も破棄し、次回は新しく読取する',async t=>{
 const f=await setup(t,1);
 await runPipeline({...f,saver:async()=>{throw Error('SAVE_FAILED')}});
 const state=await readJSON(join(f.cwd,'.codex-runtime/pipeline/state.json'));
 const deferred=Object.values(state.deferredSaves)[0];
 const second=await runPipeline({...f,saver:async()=>{throw Error('REPORT_REVISION_STALE')}});
 assert.equal(second.articles[0].resumedSave,true);
 assert.deepEqual((await readJSON(join(f.cwd,'.codex-runtime/pipeline/state.json'))).deferredSaves,{});
 await assert.rejects(readFile(join(f.cwd,'.codex-runtime/incoming',deferred.evaluation.id+'.json')),/ENOENT/);
 await runPipeline(f);assert.equal(f.evaluated.length,2);
});

test('同じ技術的失敗は4回まで遅延再試行し、5回目で要修正に止める',()=>{
 let previous;const hours=[],counts=[];
 for(let i=0;i<5;i++){const next=technicalRetry(previous,{step:'STAGE',code:'TIMEOUT',now});counts.push(next.failureCount);hours.push(next.retryAfter?(Date.parse(next.retryAfter)-now)/3600000:null);previous={...next,status:next.needsFix?'NEEDS_FIX':'OPEN',evidence:'STAGE:TIMEOUT'};}
 assert.deepEqual(counts,[1,2,3,4,5]);assert.deepEqual(hours,[1,6,12,24,null]);assert.equal(previous.needsFix,true);
 const entry={processingBlocker:{...previous}};assert.equal(retryDue(entry,now),false);assert.equal(retryDue({processingBlocker:{...previous,status:'OPEN',retryAfter:new Date(now.getTime()-1).toISOString()}},now),true);
 assert.equal(retryDue({processingBlocker:{...previous,status:'NEEDS_FIX'}},new Date(now.getTime()+1000*3600*24*365)),false);
 assert.equal(retryDue({processingBlocker:{status:'OPEN',retryAfter:'invalid'}},now),true);
 assert.equal(retryDue({processingBlocker:{...previous,status:'RESOLVED'}},now),true);
 for(const [step,code] of [['EVALUATE','AUTHENTICATION'],['EVALUATE','USAGE_LIMIT'],['EVALUATE','MODEL_UNAVAILABLE'],['STAGE','STAGING_CAPACITY'],['SYNC','SYNC_FAILED'],['STAGE','RUN_LEASE_NOT_OWNED']])
  assert.deepEqual(technicalRetry(previous,{step,code,now}),{});
 assert.equal(technicalRetry(previous,{step:'EVALUATE',code:'PUBLIC_IMAGES_UNCONFIRMED',now}).failureCount,1);
 assert.equal(technicalRetry(null,{step:'RUN',code:'PROCESS_INTERRUPTED',now}).failureCount,1);
 assert.deepEqual(technicalRetry(null,{step:'RUN',code:'OTHER',now}),{});
});
test('同じ理由が続いた記事を6時間後回しにし、少数件・未完了バッチの外れ値を除いて同期予約を上限内で見積もる',async t=>{
 assert.equal(estimateNextArticleReserveMs([10_000,90_000,340_000]),300_000);
 assert.equal(estimateNextArticleReserveMs([10_000,45_000]),45_000);
 const samples=[{count:1,elapsedMs:110_945},{count:41,elapsedMs:184_040},{count:10,elapsedMs:67_159},
  {count:26,elapsedMs:293_547,timeLimited:true}];
 assert.equal(estimateSyncReserveMs(12,samples,180_000,300_000),180_000);
 assert.equal(estimateSyncReserveMs(41,samples,180_000,300_000),300_000);
 assert.equal(estimateSyncReserveMs(26,[{count:26,elapsedMs:293_547,timeLimited:true}],300_000),300_000);
 const f=await setup(t,1),runs=join(f.cwd,'.codex-runtime/pipeline/runs');await mkdir(runs,{recursive:true});
 await atomicJSON(join(runs,`${randomUUID()}.json`),{startedAt:'2026-10-16T00:00:00Z',articles:[],syncBatch:{ids:Array(26).fill('x'),elapsedMs:293_547,failure:'PIPELINE_TIME_LIMIT'}});
 const result=await runPipeline(f);
 assert.equal(result.synced,1);assert.ok(result.syncBatch.reservedMs>=52_000);
 assert.ok(result.syncBatch.remainingBudgetMs>result.syncBatch.reservedMs);
});
test('すでに2回続けて保留中の記事も最終失敗から6時間後へ再挑戦を延ばす',()=>{
 const blocker={status:'OPEN',evidence:'STAGE:TIMEOUT',failureCount:2,observedAt:new Date(now.getTime()-30*60_000).toISOString(),retryAfter:new Date(now.getTime()+30*60_000).toISOString()};
 const retryAfter=repeatedFailureRetryAfter(blocker);
 assert.equal(Date.parse(retryAfter),now.getTime()+5.5*3600_000);
 assert.equal(repeatedFailureRetryAfter({...blocker,retryAfter:new Date(now.getTime()+7*3600_000).toISOString()}),null);
 assert.equal(repeatedFailureRetryAfter({...blocker,failureCount:1}),null);
 assert.equal(retryDue({processingBlocker:{...blocker,retryAfter}},new Date(now.getTime()+6*3600_000)),true);
});
test('既存の繰返し保留は次の起動で後回しにし、期限後は自動で再挑戦する',async t=>{
 const f=await setup(t,1),queuePath=join(f.cwd,'.app-data/discovery/evaluation-queue.json'),queue=await readJSON(queuePath);
 queue.items[0].processingBlocker={status:'OPEN',source:'execution_error',evidence:'STAGE:TIMEOUT',failureCount:2,
  observedAt:new Date(now.getTime()-30*60_000).toISOString(),retryAfter:new Date(now.getTime()+30*60_000).toISOString()};
 await atomicJSON(queuePath,queue);
 const deferred=await runPipeline(f),saved=await readJSON(queuePath);
 assert.equal(deferred.articles.length,0);
 assert.equal(f.calls.filter(call=>call==='stage-public-candidate.mjs').length,0);
 assert.equal(saved.items[0].processingBlocker.retryAfter,new Date(now.getTime()+5.5*3600_000).toISOString());
 f.clock=()=>new Date(now.getTime()+6*3600_000);
 const retried=await runPipeline(f);
 assert.equal(f.calls.filter(call=>call==='stage-public-candidate.mjs').length,1);assert.equal(retried.synced,1);
});
test('STAGEのTIMEOUTは読取段階を記録して同じ起動で再読取しない',async t=>{
 const f=await setup(t,1);let attempts=0;
 const result=await runPipeline({...f,runner:async options=>options.args[0].endsWith('/stage-public-candidate.mjs')
  ?(attempts++,{code:1,stdout:'',stderr:JSON.stringify({reason:{code:'TIMEOUT',stage:'boundary_wait'}}),elapsedMs:1})
  :f.runner(options)});
 assert.equal(attempts,1);assert.equal(result.articles[0].failure.code,'TIMEOUT');
 assert.equal(result.articles[0].failure.readerStage,'boundary_wait');
 const entry=(await readJSON(join(f.cwd,'.app-data/discovery/evaluation-queue.json'))).items[0];
 assert.equal(entry.processingBlocker.readerStage,'boundary_wait');
});
test('READER_TIMEOUTは同じ起動内で再試行せず、記事を保留して次へ進む',async t=>{
 const f=await setup(t,2),attemptsByUrl=new Map();
 const result=await runPipeline({...f,runner:async options=>options.args[0].endsWith('/stage-public-candidate.mjs')
  ?(attemptsByUrl.set(options.args[2],(attemptsByUrl.get(options.args[2])??0)+1),
    options.args[2]===f.items[0].url
     ?{code:1,stdout:'',stderr:JSON.stringify({code:'READER_TIMEOUT',stage:'scope_validation'}),elapsedMs:1}
     :f.runner(options))
  :f.runner(options)});
 assert.equal(attemptsByUrl.get(f.items[0].url),1);
 assert.equal(attemptsByUrl.get(f.items[1].url),1);
 assert.equal(result.articles[0].failure.code,'READER_TIMEOUT');
 assert.equal(result.articles[0].failure.readerStage,'scope_validation');
 assert.equal(result.articles[1].status,'synced','the next article should still be processed and synced');
});
test('同じ記事が5起動続けて同じ理由で失敗したら評価待ちのまま後回しを停止する',async t=>{
 const f=await setup(t,1);let instant=new Date(now),attempts=0;
 const runner=async options=>options.args[0].endsWith('/stage-public-candidate.mjs')
  ?(attempts++,{code:1,stdout:'',stderr:JSON.stringify({code:'TIMEOUT',stage:'boundary_wait'}),elapsedMs:1})
  :f.runner(options);
 for(let n=0;n<5;n++){
  await runPipeline({...f,clock:()=>new Date(instant),runner,maxArticles:1});
  const entry=(await readJSON(join(f.cwd,'.app-data/discovery/evaluation-queue.json'))).items[0];
  assert.equal(entry.status,'pending');assert.equal(entry.processingBlocker.failureCount,n+1);
  if(n<4)instant=new Date(entry.processingBlocker.retryAfter);
 }
 const stopped=(await readJSON(join(f.cwd,'.app-data/discovery/evaluation-queue.json'))).items[0];
 assert.equal(stopped.processingBlocker.status,'NEEDS_FIX');assert.equal(stopped.processingBlocker.retryAfter,undefined);
 const next=await runPipeline({...f,clock:()=>new Date(instant),runner,maxArticles:1});
 assert.equal(attempts,5);assert.equal(next.articles.length,0);
});
test('先頭3件が保留でも、次起動は未試行の記事へ進み、保留記事を不要判断や完了にしない',async t=>{
 const f=await setup(t,6);const blocked=new Set(f.items.slice(0,3).map(item=>item.url));
 const runner=async options=>options.args[0].endsWith('/stage-public-candidate.mjs')&&blocked.has(options.args[2])
  ?{code:1,stdout:'',stderr:JSON.stringify({code:'NETWORK_FAILED'}),elapsedMs:1}:f.runner(options);
 const first=await runPipeline({...f,runner,maxArticles:3});assert.equal(first.synced,0);
 const second=await runPipeline({...f,runner,maxArticles:3});assert.equal(second.synced,3);assert.equal(second.status,'checkpoint');
 const queue=await readJSON(join(f.cwd,'.app-data/discovery/evaluation-queue.json'));
 for(const entry of queue.items.filter(item=>blocked.has(item.url))){assert.equal(entry.status,'pending');assert.equal(entry.processingBlocker.failureCount,1);assert.equal(retryDue(entry,now),false);}
});

test('32候補を保存した後、SYNCとVERIFYを各1回だけ呼び、全件を照合する', async t => {
  const f = await setup(t, 33); const groups = [];
  const result = await runPipeline({ ...f, maxArticles: 32, runner: async options => {
    if (options.args[0].endsWith('/sync-cloudflare.mjs')) {
      assert.equal(f.evaluated.length, 32); groups.push(options.args.slice(1));
    }
    return f.runner(options);
  } });
  assert.equal(result.articles.length, 32); assert.equal(result.synced, 32);
  assert.equal(result.syncBatch.count, 32); assert.equal(groups.length, 1); assert.equal(groups[0].length, 32);
  assert.equal(f.calls.filter(c => c === 'verify-pipeline-sync.mjs').length, 1);
  assert.ok(result.articles.every(a => a.publicComplete && Number.isFinite(a.steps.syncMs)
    && Number.isFinite(a.steps.verifyMs) && a.syncTimeAllocation === 'equal_share_of_final_batch'));
});

test('404は2回確認後に記事削除として対象外にし、全件404でも一覧を同期する', async t => {
  const f = await setup(t, 1); let stages = 0;
  const runner = async options => {
    if (options.args[0].endsWith('/stage-public-candidate.mjs')) {
      stages++; return { code: 1, stdout: '', stderr: JSON.stringify({ code: 'HTTP_404' }), elapsedMs: 1 };
    }
    return f.runner(options);
  };
  const result = await runPipeline({ ...f, runner });
  assert.equal(stages, 2); assert.equal(result.ineligible, 1); assert.equal(result.synced, 0);
  assert.equal(result.articles[0].exclusion.code, 'HTTP_404'); assert.equal(result.articles[0].failure, undefined);
  const entry = (await readJSON(join(f.cwd, '.app-data/discovery/evaluation-queue.json'))).items[0];
  assert.equal(entry.status, 'ineligible'); assert.equal(entry.ineligibleReason, 'deleted'); assert.match(entry.ineligibleDetail, /HTTP 404/);
  assert.equal(f.calls.filter(c => c === 'sync-cloudflare.mjs').length, 1); assert.equal(f.evaluated.length, 0);
  await runPipeline({ ...f, runner }); assert.equal(stages, 2);
});

test('既存404保留を再読取せず理由付き対象外へ移し、更新後も対象外を保持する', async t => {
  const f = await setup(t, 1), path = join(f.cwd, '.app-data/discovery/evaluation-queue.json');
  const queue = await readJSON(path);
  queue.items[0].reportId = 'missing-old-partial';
  queue.items[0].processingBlocker = { source: 'execution_error', status: 'OPEN', evidence: 'STAGE:HTTP_404', observedAt: now.toISOString(), retryAfter: '2099-01-01T00:00:00Z' };
  await atomicJSON(path, queue);
  const result = await runPipeline(f);
  assert.equal(result.reclassified404.length, 1); assert.equal(f.evaluated.length, 0);
  assert.equal(f.calls.filter(c => c === 'stage-public-candidate.mjs').length, 0);
  await runPipeline(f);
  const entry = (await readJSON(path)).items[0];
  assert.equal(entry.status, 'ineligible'); assert.equal(entry.processingBlocker.status, 'RESOLVED');
  assert.equal(entry.processingBlocker.retryAfter, undefined);
});

test('評価の利用枠停止後も、それ以前に保存済みの記事は最後の一括同期で反映する', async t => {
  const f = await setup(t, 3); let calls = 0;
  const result = await runPipeline({ ...f, evaluator: async options => {
    if (++calls === 2) throw Error('USAGE_LIMIT'); return f.evaluator(options);
  } });
  assert.equal(result.failure, 'USAGE_LIMIT'); assert.equal(result.synced, 1); assert.equal(calls, 2);
  assert.equal(result.status, 'checkpoint'); assert.equal(result.syncBatch.count, 1);
});

test('同期の予約時間に入ったら新しい記事を始めず、保存分だけ同期して50分以内で区切る', async t => {
  const f = await setup(t, 3); let elapsed = 0; f.config.maxRunMs = 10_000; f.config.syncReserveMs = 1_000;
  const result = await runPipeline({ ...f, clock: () => new Date(now.getTime() + elapsed), saver: async options => {
    const saved = await f.saver(options); elapsed = 9_000; return saved;
  } });
  assert.equal(result.checkpointReason, 'SYNC_TIME_RESERVED'); assert.equal(result.failure, undefined);
  assert.equal(result.synced, 1); assert.equal(f.evaluated.length, 1); assert.ok(result.elapsedMs < f.config.maxRunMs);
  assert.equal(result.syncBatch.count, 1);
});

test('一括照合の1件でも不一致なら全件を未確定の同期待ちに残す', async t => {
  const f = await setup(t, 3); let verifyCalls = 0;
  const first = await runPipeline({ ...f, runner: async options => {
    if (options.args[0].endsWith('/verify-pipeline-sync.mjs')) {
      verifyCalls++; return { code: 0, stderr: '', stdout: JSON.stringify({ status: 'verified', count: 1, fingerprints: {} }), elapsedMs: 1 };
    }
    return f.runner(options);
  } });
  assert.equal(first.synced, 0); assert.equal(first.failure, 'SYNC_CONTENT_UNCONFIRMED'); assert.equal(verifyCalls, 2);
  assert.equal(Object.keys((await readJSON(join(f.cwd, '.codex-runtime/pipeline/state.json'))).pendingSync).length, 3);
  const resumed = await runPipeline(f); assert.equal(resumed.synced, 3); assert.equal(f.evaluated.length, 3);
});


test('処理途中で同期予約時間を迎えた子工程を止め、先に保存した記事を同期する', async t => {
  const f = await setup(t, 3); f.config.maxRunMs = 10_000; f.config.syncReserveMs = 1_000;
  let elapsed = 0, stages = 0;
  const result = await runPipeline({ ...f, clock: () => new Date(now.getTime() + elapsed),
    saver: async options => { const saved = await f.saver(options); elapsed = 7_500; return saved; },
    runner: async options => {
      if (options.args[0].endsWith('/stage-public-candidate.mjs') && ++stages === 2) {
        assert.equal(options.timeoutMs, 1_500); elapsed = 8_900;
        return { code: null, stdout: '', stderr: '', timedOut: true, elapsedMs: 100 };
      }
      return f.runner(options);
    } });
  assert.equal(result.synced, 1); assert.equal(result.failure, undefined); assert.equal(stages, 2);
  assert.equal(result.articles[1].status, 'deferred'); assert.equal(result.checkpointReason, 'SYNC_TIME_RESERVED');
  assert.equal(Object.keys((await readJSON(join(f.cwd, '.codex-runtime/pipeline/state.json'))).pendingSync).length, 0);
});
