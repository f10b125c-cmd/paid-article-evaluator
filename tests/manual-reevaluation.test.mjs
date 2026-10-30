import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runManualReevaluation } from '../src/pipeline/manual-reevaluation.mjs';

function fixtures(count = 2) {
  return Array.from({ length: count }, (_, index) => ({ id: `article-${index + 1}`,
    article: { site: 'note', url: `https://note.com/example/n/article${index + 1}` },
    evaluatedAt: `2026-10-01T00:0${index}:00.000Z`, scores: { Q: { score: 80 } }, source: { priceJPY: 2000 } }));
}

async function testWorkspace(count = 2) {
  const cwd = await mkdtemp(join(tmpdir(), 'manual-reevaluation-'));
  const reports = fixtures(count), evaluated = [], commands = [];
  let failVerify = false;
  let activeLease = null;
  const fakeRunLease = async (action, options = {}) => {
    if (action === 'status') return { lease: activeLease, expired: false };
    if (action === 'acquire') {
      if (activeLease) return { acquired: false, reason: 'OTHER_RUN_ACTIVE', lease: activeLease };
      activeLease = { owner: options.owner, leaseId: 'test-lease', heartbeatAt: new Date().toISOString() };
      return { acquired: true, lease: activeLease };
    }
    if (activeLease?.owner !== options.owner || activeLease?.leaseId !== options.leaseId)
      throw new Error('RUN_LEASE_NOT_OWNED');
    if (action === 'heartbeat') return { renewed: true };
    if (action === 'release') { activeLease = null; return { released: true }; }
    throw new Error('INVALID_RUN_LEASE_INPUT');
  };
  const dependencies = {
    listReports: async () => structuredClone(reports),
    stagePublicCandidate: async ({ url, root }) => {
      const report = reports.find(item => item.article.url === url), directory = join(root, report.id);
      await mkdir(directory, { recursive: true });
      const path = join(directory, 'article.json'); await writeFile(path, '{}');
      const status = await fakeRunLease('status');
      assert.equal(status.lease?.owner, 'manual-reevaluation-q70-3000');
      return { status: 'staged', path };
    },
    evaluateStaged: async ({ stagedPath, stagingRoot, cwd: workdir }) => {
      assert.ok(stagedPath.startsWith(stagingRoot));
      const report = reports.find(item => stagedPath.includes(item.id));
      const inputPath = join(workdir, '.codex-runtime/test-evaluated', `${report.id}.json`);
      await mkdir(join(workdir, '.codex-runtime/test-evaluated'), { recursive: true });
      const evaluatedAt = `2026-10-30T00:00:${String(evaluated.length).padStart(2, '0')}.000Z`;
      await writeFile(inputPath, JSON.stringify({ id: report.id, evaluatedAt }));
      evaluated.push(report.id);
      return { status: 'evaluated', id: report.id, inputPath };
    },
    saveEvaluated: async ({ evaluation }) => {
      const saved = JSON.parse(await readFile(evaluation.inputPath, 'utf8'));
      const report = reports.find(item => item.id === evaluation.id);
      report.evaluatedAt = saved.evaluatedAt;
      return { status: 'completed', id: report.id, recommendation: 'HOLD' };
    },
    runCommand: async options => {
      commands.push(options.args);
      if (options.args[0].endsWith('sync-cloudflare.mjs')) return { code: 0, stdout: 'sync completed', stderr: '' };
      assert.ok(options.args[0].endsWith('verify-pipeline-sync.mjs'));
      if (failVerify) { failVerify = false; return { code: 1, stdout: '', stderr: 'verification failed' }; }
      const ids = options.args.slice(1).map(arg => arg.slice('--id='.length));
      return { code: 0, stdout: `${JSON.stringify({ status: 'verified', count: ids.length,
        fingerprints: Object.fromEntries(ids.map(id => [id, 'a'.repeat(64)])) })}\n`, stderr: '' };
    },
    runLease: fakeRunLease,
  };
  return { cwd, reports, evaluated, commands, dependencies, setFailVerify: value => { failVerify = value; } };
}

test('plan mode reports the current selected count without enforcing the historical 409', async () => {
  const workspace = await testWorkspace(2);
  try {
    const result = await runManualReevaluation({ cwd: workspace.cwd, dependencies: workspace.dependencies });
    assert.equal(result.status, 'planned');
    assert.equal(result.selected, 2);
    assert.equal(result.estimate.elapsedMs, 69_754 * 2);
    assert.deepEqual(workspace.evaluated, []);
    assert.deepEqual(workspace.commands, []);
  } finally { await rm(workspace.cwd, { recursive: true, force: true }); }
});

test('saved reports sync as one batch and are marked complete only after fingerprint verification', async () => {
  const workspace = await testWorkspace(2);
  try {
    const result = await runManualReevaluation({ cwd: workspace.cwd, execute: true, boundaryGuardMs: -1,
      dependencies: workspace.dependencies });
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.equal(result.synced, 2);
    assert.deepEqual(workspace.evaluated, ['article-1', 'article-2']);
    assert.equal(workspace.commands.length, 2);
    assert.ok(workspace.commands[0][0].endsWith('sync-cloudflare.mjs'));
    assert.deepEqual(workspace.commands[0].slice(1), ['--force-report=article-1', '--force-report=article-2']);
    assert.ok(workspace.commands[1][0].endsWith('verify-pipeline-sync.mjs'));
    const progress = JSON.parse(await readFile(result.progressPath, 'utf8'));
    assert.equal(progress.items['article-1'].status, 'synced');
    assert.equal(progress.items['article-2'].status, 'synced');
    assert.equal(progress.items['article-2'].fingerprint, 'a'.repeat(64));
  } finally { await rm(workspace.cwd, { recursive: true, force: true }); }
});

test('pipeline lease conflict records a checkpoint and resume syncs saved work before continuing without re-evaluation', async () => {
  const workspace = await testWorkspace(2);
  let acquireCount = 0;
  const conflictAfterFirstArticle = async (action, options = {}) => {
    if (action === 'acquire' && ++acquireCount === 2)
      return { acquired: false, reason: 'OTHER_RUN_ACTIVE', lease: { owner: 'pipeline-worker' } };
    return workspace.dependencies.runLease(action, options);
  };
  try {
    const first = await runManualReevaluation({ cwd: workspace.cwd, execute: true, boundaryGuardMs: -1,
      dependencies: { ...workspace.dependencies, runLease: conflictAfterFirstArticle } });
    assert.equal(first.status, 'checkpointed');
    assert.equal(first.synced, 0);
    assert.equal(first.pendingSync, 1);
    const firstProgress = JSON.parse(await readFile(first.progressPath, 'utf8'));
    assert.equal(firstProgress.checkpoint.reason, 'PIPELINE_ACTIVE');
    assert.equal(firstProgress.items['article-1'].status, 'saved_pending_sync');

    const resumed = await runManualReevaluation({ cwd: workspace.cwd, execute: true, boundaryGuardMs: -1,
      dependencies: workspace.dependencies });
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.synced, 2);
    assert.deepEqual(workspace.evaluated, ['article-1', 'article-2']);
    assert.equal(workspace.commands.filter(args => args[0].endsWith('sync-cloudflare.mjs')).length, 2);
  } finally { await rm(workspace.cwd, { recursive: true, force: true }); }
});

test('near an hourly start the script waits without a lease and checkpoints when the pipeline takes ownership', async () => {
  const workspace = await testWorkspace(1);
  const start = new Date(2026, 9, 30, 10, 40, 0, 0);
  let current = start, waitMs = null;
  const baseLease = workspace.dependencies.runLease;
  const dependencies = { ...workspace.dependencies,
    runLease: async (action, options) => {
      if (action === 'status' && waitMs !== null)
        return { lease: { owner: 'pipeline-worker', heartbeatAt: current.toISOString() }, expired: false };
      return baseLease(action, options);
    } };
  try {
    const result = await runManualReevaluation({ cwd: workspace.cwd, execute: true, clock: () => current,
      boundaryGuardMs: 25 * 60_000, pipelineLaunchGraceMs: 90_000,
      sleep: async ms => { waitMs = ms; current = new Date(current.getTime() + ms); }, dependencies });
    assert.equal(waitMs, 21.5 * 60_000);
    assert.equal(result.status, 'checkpointed');
    assert.equal(result.checkpoint.reason, 'PIPELINE_ACTIVE');
    assert.deepEqual(workspace.evaluated, []);
  } finally { await rm(workspace.cwd, { recursive: true, force: true }); }
});

test('simultaneous manual re-evaluation invocations cannot overwrite the same checkpoint', async () => {
  const workspace = await testWorkspace(1);
  let stageStarted, releaseStage;
  const started = new Promise(resolve => { stageStarted = resolve; });
  const stageGate = new Promise(resolve => { releaseStage = resolve; });
  const dependencies = { ...workspace.dependencies,
    stagePublicCandidate: async options => { stageStarted(); await stageGate; return workspace.dependencies.stagePublicCandidate(options); } };
  try {
    const first = runManualReevaluation({ cwd: workspace.cwd, execute: true, boundaryGuardMs: -1, dependencies });
    await started;
    await assert.rejects(runManualReevaluation({ cwd: workspace.cwd, execute: true, boundaryGuardMs: -1,
      dependencies: workspace.dependencies }), /REEVALUATION_ALREADY_RUNNING/);
    releaseStage();
    assert.equal((await first).status, 'completed');
    assert.deepEqual(workspace.evaluated, ['article-1']);
  } finally { releaseStage?.(); await rm(workspace.cwd, { recursive: true, force: true }); }
});

test('sync verification failure remains resumable and does not repeat a saved evaluation', async () => {
  const workspace = await testWorkspace(1);
  workspace.setFailVerify(true);
  try {
    const first = await runManualReevaluation({ cwd: workspace.cwd, execute: true, boundaryGuardMs: -1,
      dependencies: workspace.dependencies });
    assert.equal(first.status, 'sync_pending');
    assert.equal(first.pendingSync, 1);
    assert.deepEqual(workspace.evaluated, ['article-1']);
    const second = await runManualReevaluation({ cwd: workspace.cwd, execute: true, boundaryGuardMs: -1,
      dependencies: workspace.dependencies });
    assert.equal(second.status, 'completed');
    assert.deepEqual(workspace.evaluated, ['article-1']);
  } finally { await rm(workspace.cwd, { recursive: true, force: true }); }
});

test('evaluation prompt uses registered comparison settings and stays under the 8000 character limit', async () => {
  const prompt = await readFile(new URL('../config/evaluation-prompt.md', import.meta.url), 'utf8');
  assert.ok(prompt.length <= 8000);
  assert.match(prompt, /既知知識・学習課題は projectComparisonSettings の登録内容に従う/);
  assert.match(prompt, /家計管理・新NISA・高配当株・アフィリエイトの仕組み・Instagram運用・ブログ\/SEOは実践済み/);
  assert.doesNotMatch(prompt, /4領域の基礎は未習得という明示回答がある/);
  assert.doesNotMatch(prompt, /その他の既知知識・テーマ専門知識は未確認/);
});
