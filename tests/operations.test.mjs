import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dueBatchDate, readBatch, saveBatch, listBatches, validBatchDate } from '../src/operations/batches.mjs';
import { saveReadingProgress } from '../src/operations/reading-progress.mjs';
import { executionDelta, stalledExecution, executionStatus } from '../src/operations/execution.mjs';
import { atomicJSON } from '../src/operations/batches.mjs';
import { syncRecordPayload } from '../src/cloudflare/sync-sql.mjs';
import { verifySyncedRecords } from '../src/cloudflare/verify-sync.mjs';
import { previousTokyoDay, articleEvaluationState, summarizeBatch } from '../src/app/public/batch-view.mjs';
import { parseWranglerResponse, classifyWranglerFailure, safeWranglerStderrTail } from '../src/cloudflare/d1-command.mjs';

const url = 'https://note.com/example/n/sample';
const snapshot = at => ({ version: 1, observedAt: at, new: { brain: [], note: [{ site: 'note', url, title: 'テスト記事', genre: 'SNS' }], tips: [] },
  popular: { brain: [], note: [], tips: [] }, stale: {},
  sources: [{ site: 'note', kind: 'new', status: 'ok', label: 'note new' }],
  coverage: Object.fromEntries(['brain','note','tips'].flatMap(site => ['new','popular'].map(kind => [`${site}_${kind}`, { status: 'target_reached', target: kind === 'new' ? 50 : 8 }]))),
});
const progress = () => ({ site: 'note', url, observedAt: '2026-10-16T01:00:00.000Z', pageSignature: 'a'.repeat(64),
  bodyComplete: false, boundaryConfirmed: true, position: '手順の図2の続き', inventoryComplete: true,
  images: [{ key: 'figure-1', read: true, note: '手順の分岐を図示' }, { key: 'figure-2', read: false, note: '' }], nextAction: '図2を拡大して読む' });

test('Wranglerの進捗付きファイル書込み応答を読み、失敗・途中切れを成功にしない', () => {
  const response = [{ results: [{ changes: 1 }], success: true }];
  assert.deepEqual(parseWranglerResponse(JSON.stringify(response)), response);
  assert.deepEqual(parseWranglerResponse('Uploading...\nStarting import...\n' + JSON.stringify(response, null, 2) + '\n'), response);
  assert.throws(() => parseWranglerResponse('[{"success":false,"results":[]}]'), error => {
    assert.match(error.message, /D1_INVALID_RESPONSE/); assert.equal(error.diagnostics.failedItemCount, 1);
    assert.equal(error.diagnostics.stdoutBytes, Buffer.byteLength('[{"success":false,"results":[]}]')); return true;
  });
  assert.throws(() => parseWranglerResponse('Starting import...\n[{"success":true'), error => {
    assert.match(error.message, /D1_INVALID_RESPONSE/); assert.equal(error.diagnostics.parsedArrayCount, 0);
    assert.equal(JSON.stringify(error.diagnostics).includes('success'), false); return true;
  });
});

test('WranglerのOAuth切れを認証エラーに分類し、stderr末尾から秘密値を伏せる', () => {
  assert.equal(classifyWranglerFailure({ stderr: 'Set CLOUDFLARE_API_TOKEN or run wrangler login' }), 'AUTHENTICATION');
  assert.equal(classifyWranglerFailure({ stderr: 'You are not logged in' }), 'AUTHENTICATION');
  assert.equal(classifyWranglerFailure({ stderr: 'Error: ENOTFOUND api.cloudflare.com' }), 'DNS');
  const safe = safeWranglerStderrTail([
    'Error: CLOUDFLARE_API_TOKEN=super-secret-token',
    'Authorization: Bearer abc.def.ghi',
    '{"accessToken":"another-secret","clientSecret":"third-secret"}',
    '--api-token=flag-secret',
    'Please run npx wrangler login',
  ].join('\n'));
  assert.match(safe, /npx wrangler login/);
  assert.match(safe, /\[REDACTED\]/);
  assert.doesNotMatch(safe, /super-secret-token|abc\.def\.ghi|another-secret|third-secret|flag-secret/);
  assert.match(safeWranglerStderrTail('x'.repeat(5000)), /stderr末尾4096バイト/);
});

test('予定23時の日付と翌朝に見る日付は日本時間で判定する', () => {
  assert.equal(dueBatchDate('2026-10-16T13:59:59Z'), '2026-10-15');
  assert.equal(dueBatchDate('2026-10-16T14:00:00Z'), '2026-10-16');
  assert.equal(dueBatchDate('2026-10-16T15:01:00Z'), '2026-10-16');
  assert.equal(previousTokyoDay('2026-10-16T14:30:00Z'), '2026-10-15');
  assert.equal(previousTokyoDay('2026-10-16T15:01:00Z'), '2026-10-16');
  assert.equal(validBatchDate('2026-02-30'), false);
  assert.equal(validBatchDate('../private'), false);
});

test('翌夜も前日の一覧を保持し、未取得の日は別の日の一覧へすり替えない', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'article-batches-'));
  const first = await saveBatch(snapshot('2026-10-15T14:04:00Z'), { baseDir });
  await saveBatch(snapshot('2026-10-16T14:04:00Z'), { baseDir });
  assert.deepEqual(await readBatch('2026-10-15', baseDir), first);
  assert.equal((await listBatches(baseDir)).length, 2);
  assert.equal(await readBatch('2026-10-14', baseDir), null);
  await assert.rejects(saveBatch(snapshot('2026-10-16T01:00:00Z'), { baseDir }), /BATCH_ALREADY_COLLECTED/);
  const repaired = snapshot('2026-10-16T01:00:00Z'); repaired.new.note = [];
  assert.deepEqual((await saveBatch(repaired, { baseDir, repair: true })).new.note, first.new.note);
});

test('途中の画像確認を再開し、同じ保存を進捗増として数えず、ページ変更時は既読を引き継がない', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'article-reading-'));
  const first = await saveReadingProgress(progress(), baseDir);
  assert.equal(first.readImages, 1); assert.equal(first.remainingImages, 1);
  assert.equal((await saveReadingProgress(progress(), baseDir)).progressUnits, first.progressUnits);
  const moved = progress(); moved.position = '手順の図3の続き';
  assert.equal((await saveReadingProgress(moved, baseDir)).progressUnits, first.progressUnits + 1);
  // 以下の完成化は、最後に保存した同じ本文位置から続ける。
  const second = progress(); second.images[1].read = true; second.bodyComplete = true;
  second.position = moved.position;
  assert.equal((await saveReadingProgress(second, baseDir)).progressUnits, first.progressUnits + 3);
  const changed = progress(); changed.pageSignature = 'b'.repeat(64); changed.images.forEach(i => i.read = false);
  const reset = await saveReadingProgress(changed, baseDir);
  assert.equal(reset.pageChanged, true); assert.equal(reset.readImages, 0);
  await assert.rejects(saveReadingProgress({ ...progress(), html: '<p>保存禁止</p>' }, baseDir), /INVALID_READING_PROGRESS/);
});

test('未完了のまま連続2回進展がない場合だけ停滞を検知し、読取が進めば停滞にしない', () => {
  const before = { completed: 10, reading: 2 }, after = { completed: 10, reading: 2, pending: 100 };
  const run = { after, delta: executionDelta(before, after) };
  assert.equal(stalledExecution([run]), false);
  assert.equal(stalledExecution([run, run]), true);
  assert.equal(stalledExecution([run, { after, delta: { completed: 0, reading: 1 } }]), false);
  assert.equal(stalledExecution([{ ...run, after: { ...after, pending: 0 } }, run]), false);
});

test('個別記事の失敗・進捗報告・次回予約を理由に残件のある実行を閉じない', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'article-execution-'));
  const now = new Date('2026-10-16T11:00:00Z');
  await saveBatch(snapshot('2026-10-15T14:04:00Z'), { baseDir });
  await atomicJSON(join(baseDir, 'discovery/evaluation-queue.json'), { items: [{ status: 'pending' }] });
  assert.equal((await executionStatus('start', { baseDir, now })).continuationRequired, true);
  for (const reason of ['completed', '2記事の取得に失敗。次の毎時起動で続行', '状況を報告したため終了'])
    await assert.rejects(executionStatus('finish', { baseDir, now, reason }), /CANNOT_FINISH_WITH_UNRESOLVED_WORK/);
  await executionStatus('checkpoint', { baseDir, now, reason: 'この記事の取得に失敗。他の記事へ進む' });
  const saved = JSON.parse(await readFile(join(baseDir, 'operations/execution.json'), 'utf8'));
  assert.equal(saved.history.length, 0);
  assert.equal(saved.active.checkpoint.reason, 'この記事の取得に失敗。他の記事へ進む');
  await atomicJSON(join(baseDir, 'discovery/evaluation-queue.json'), { items: [] });
  assert.equal((await executionStatus('finish', { baseDir, now, reason: 'completed' })).continuationRequired, false);
});

test('評価残件がゼロでも日次収集が未実施なら実行を閉じない', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'article-execution-missing-'));
  const now = new Date('2026-10-16T11:00:00Z');
  await executionStatus('start', { baseDir, now });
  await assert.rejects(executionStatus('finish', { baseDir, now, reason: '次回へ回す' }), /CANNOT_FINISH_WITH_UNRESOLVED_WORK/);
});

test('D1は同じIDの存在だけでなく、評価JSONと二つのMarkdownと要約の内容一致を検証する', () => {
  const report = { id: 'note-test', article: { site: 'note', title: '例', url }, source: { scopeStatus: 'verified_public' } };
  const record = { report, evaluationMarkdown: '完成版の評価', writingNoteMarkdown: '執筆ノート' };
  const p = syncRecordPayload(record);
  const row = { id: report.id, summary_json: p.summaryJson, report_json: p.reportJson, evaluation_md: record.evaluationMarkdown, writing_note_md: record.writingNoteMarkdown };
  assert.equal(verifySyncedRecords([record], [row])[report.id], p.fingerprint);
  for (const field of ['summary_json','report_json','evaluation_md','writing_note_md'])
    assert.throws(() => verifySyncedRecords([record], [{ ...row, [field]: '古い内容' }]), /READBACK_MISMATCH/);
  assert.throws(() => verifySyncedRecords([record], []), /READBACK_MISSING/);
});

test('ホームは部分評価・未同期・前回候補を評価完了へ数えず、購入holdとは区別する', () => {
  const item = { site: 'note', url }, report = { source: { scopeStatus: 'verified_public', unreadImageCount: 0 }, decision: { recommendation: 'hold' } };
  const discovery = { queue: { current: { [url]: { status: 'evaluated', synced: true } } }, stale: {} };
  assert.equal(articleEvaluationState(item, report, discovery), 'complete');
  assert.equal(articleEvaluationState(item, { ...report, source: { scopeStatus: 'partial', unreadImageCount: 1 } }, discovery), 'partial');
  discovery.queue.current[url].synced = false;
  assert.equal(articleEvaluationState(item, report, discovery), 'unverified');
  discovery.stale.note_new = true;
  const counts = summarizeBatch([item], new Map([[url, report]]), discovery);
  assert.equal(counts.complete, 0); assert.equal(counts.total, 0); assert.equal(counts.stale, 1);
});
