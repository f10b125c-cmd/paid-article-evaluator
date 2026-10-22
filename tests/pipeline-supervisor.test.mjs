import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runLease } from '../src/operations/control.mjs';
import { readJSON } from '../src/operations/batches.mjs';
import { supervisePipeline } from '../src/pipeline/supervisor.mjs';

test('監視側はactiveStepが欠けても最後のrunning工程を特定し、工程を閉じて状態を保持する', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'pipeline-supervisor-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, 'config'), { recursive: true });
  await mkdir(join(cwd, 'scripts'), { recursive: true });
  await mkdir(join(cwd, '.codex-runtime/pipeline/runs'), { recursive: true });
  await copyFile('config/pipeline.json', join(cwd, 'config/pipeline.json'));
  await copyFile('scripts/pipeline-lease-helper.mjs', join(cwd, 'scripts/pipeline-lease-helper.mjs'));
  await mkdir(join(cwd, 'src/operations'), { recursive: true });
  await copyFile('src/operations/control.mjs', join(cwd, 'src/operations/control.mjs'));
  await copyFile('src/operations/file-lock.mjs', join(cwd, 'src/operations/file-lock.mjs'));
  await copyFile('src/operations/batches.mjs', join(cwd, 'src/operations/batches.mjs'));
  await copyFile('src/operations/lease-guard.mjs', join(cwd, 'src/operations/lease-guard.mjs'));
  const configPath = join(cwd, 'config/pipeline.json'), config = JSON.parse(await readFile(configPath, 'utf8'));
  config.watchdogStepMs = 60_000; config.watchdogArticleMs = 60_000;
  await writeFile(configPath, JSON.stringify(config));
  const baseDir = join(cwd, '.app-data'), lease = await runLease('acquire', {
    owner: config.workerOwner, baseDir, exclusive: true, now: new Date(),
  });
  const runId = randomUUID(), startedAt = new Date().toISOString(), stalledAt = new Date(Date.now() - 120_000).toISOString();
  const run = { runId, leaseId: lease.lease.leaseId, status: 'running', startedAt,
    activeStep: null,
    activeArticle: { site: 'brain', url: 'https://example.invalid/article', startedAt },
    articles: [{ site: 'brain', url: 'https://example.invalid/article', status: 'running', steps: {} }],
    steps: [
      { step: 'FINAL_RECONCILIATION', status: 'running', startedAt: new Date(Date.now() - 130_000).toISOString() },
      { step: 'SYNC_BATCH', status: 'running', startedAt: stalledAt },
    ], syncBatch: { status: 'running', startedAt: stalledAt }, syncBatches: [{ status: 'running', startedAt: stalledAt }] };
  const runPath = join(cwd, '.codex-runtime/pipeline/runs', `${runId}.json`);
  await writeFile(runPath, JSON.stringify(run));
  await writeFile(join(cwd, '.codex-runtime/pipeline/latest-run.json'), JSON.stringify(run));
  const statePath = join(cwd, '.codex-runtime/pipeline/state.json');
  const state = { active: { site: 'brain', url: run.activeArticle.url, phase: 'save', runId },
    pendingSync: { savedReport: { site: 'note', url: 'https://example.invalid/saved' } } };
  await writeFile(statePath, JSON.stringify(state));
  const workerPath = join(cwd, 'hanging-worker.mjs');
  await writeFile(workerPath, 'setInterval(() => {}, 1000);\n');

  const result = await supervisePipeline({ cwd, workerPath, pollMs: 30 });
  assert.equal(result.status, 'interrupted');
  assert.equal(result.code, 'PIPELINE_WATCHDOG_TIMEOUT');
  const saved = await readJSON(runPath);
  assert.equal(saved.status, 'interrupted');
  assert.equal(saved.interruption.step, 'SYNC_BATCH');
  assert.equal(saved.steps[0].status, 'timed_out');
  assert.equal(saved.steps[1].status, 'timed_out');
  assert.equal(saved.syncBatch.status, 'interrupted');
  assert.equal(saved.syncBatches[0].status, 'interrupted');
  assert.equal(saved.activeStep.step, 'SYNC_BATCH');
  assert.ok(saved.steps.every(step => step.endedAt));
  assert.equal(saved.articles[0].status, 'held');
  assert.equal((await readJSON(statePath)).pendingSync.savedReport.url, state.pendingSync.savedReport.url);
  assert.equal((await readJSON(statePath)).active.runId, runId);
  assert.equal((await runLease('status', { baseDir })).lease, null);
});
