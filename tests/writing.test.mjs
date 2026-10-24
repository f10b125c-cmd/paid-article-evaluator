import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, readdir, rm, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeContext, makeAnalysis } from './fixtures/evaluation-fiction.mjs';
import { validateAnalysis } from '../src/evaluation/validate-analysis.mjs';
import { decidePurchase } from '../src/evaluation/decide-purchase.mjs';
import { renderWritingNote } from '../src/writing/render-note.mjs';
import { saveWritingNote } from '../src/writing/save-note.mjs';

function completed(edit = () => {}) {
  const context = makeContext(), raw = makeAnalysis(); edit(raw, context);
  const validated = validateAnalysis(raw, context); assert.equal(validated.status, 'valid');
  const analysis = validated.analysis;
  return { analysis, context, decision: decidePurchase({ ...context, analysis, now: '2026-09-19T01:00:00Z' }),
    metadata: { title: '架空例：プロフィール設計', url: null, analysisId: 'analysis-fiction',
      site: 'fiction', author: null,
      evaluatedAt: '2026-09-19T01:00:00Z', fictional: true } };
}
test('完了した架空評価から別の執筆ノートを生成する', () => {
  const markdown = renderWritingNote(completed());
  for (const text of ['架空のテスト資料', '参考になる記事構成', '別解釈', '反証条件',
    '自分のテーマで書くなら', '評価者による補足例', '有料部分の実際の内容', '本人の追記']) assert.ok(markdown.includes(text));
  assert.equal(markdown.includes(makeContext().paragraphs[0].text), false);
});
test('推奨・保留・見送りでも学びを保存対象にする', () => {
  for (const price of [1980, 2500, 4000]) {
    const input = completed((raw, context) => { context.source.currentPrice = price; });
    assert.ok(renderWritingNote(input).includes('執筆参考ノート'));
  }
});
test('生の分析・未完了・捏造された判定をノートにしない', () => {
  const input = completed();
  assert.throws(() => renderWritingNote({ ...input, analysis: makeAnalysis() }), /COMPLETED_ANALYSIS/);
  assert.throws(() => renderWritingNote({ ...input, decision: { decisionStatus: 'decided', recommendation: 'buy' } }), /COMPLETED_ANALYSIS/);
});
test('HTML・モデルが作ったリンクを表示用Markdownとしてエスケープする', () => {
  const input = completed(raw => { raw.writingLearnings.draft.audienceHypothesis = '<script>example</script> [案](https://example.invalid)'; });
  const markdown = renderWritingNote(input);
  assert.equal(markdown.includes('<script>'), false);
  assert.ok(markdown.includes('&lt;script&gt;'));
  assert.equal(markdown.includes('[案](https://example.invalid)'), false);
});
test('同内容の再保存は再利用し、本人の追記は別名で保護する', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'article-note-test-'));
  try {
    const args = { baseDir, site: 'fiction', articleId: 'article-1', analysisId: 'analysis-1', markdown: renderWritingNote(completed()) };
    const first = await saveWritingNote(args), second = await saveWritingNote(args);
    assert.equal(first.status, 'saved'); assert.equal(second.status, 'reused'); assert.equal(first.path, second.path);
    await writeFile(first.path, args.markdown + '\n本人の追記\n', 'utf8');
    const third = await saveWritingNote(args);
    assert.equal(third.status, 'saved_alternate'); assert.notEqual(third.path, first.path);
    assert.ok((await readFile(first.path, 'utf8')).endsWith('本人の追記\n'));
    assert.equal((await readFile(third.path, 'utf8')), args.markdown);
  } finally { await rm(baseDir, { recursive: true, force: true }); }
});
test('同時保存でも同内容を二重に作らず、一時ファイルを片付ける', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'article-note-parallel-'));
  try {
    const args = { baseDir, site: 'fiction', articleId: 'article-1', analysisId: 'analysis-1', markdown: '架空のノート\n'.repeat(1000) };
    const results = await Promise.all([saveWritingNote(args), saveWritingNote(args)]);
    assert.equal(results[0].path, results[1].path);
    assert.equal((await readdir(join(baseDir, 'fiction', 'article-1'))).length, 1);
  } finally { await rm(baseDir, { recursive: true, force: true }); }
});
test('データルートの外部参照は許可し、実体側へ保存する', { skip: process.platform === 'win32' ? 'Windows実機のリンク作成権限は別途確認' : false }, async () => {
  const parent = await mkdtemp(join(tmpdir(), 'article-note-root-link-'));
  const outside = await mkdtemp(join(tmpdir(), 'article-note-root-target-'));
  const baseDir = join(parent, 'data');
  try {
    await symlink(outside, baseDir);
    const result = await saveWritingNote({ baseDir, site: 'fiction', articleId: 'article-1',
      analysisId: 'analysis-1', markdown: renderWritingNote(completed()) });
    assert.equal(result.status, 'saved');
    assert.equal(await realpath(result.path), await realpath(join(outside, 'fiction', 'article-1', 'analysis-1--v1.md')));
    assert.deepEqual(await readdir(join(outside, 'fiction', 'article-1')), ['analysis-1--v1.md']);
    assert.deepEqual(await readdir(parent), ['data']);
  } finally { await rm(parent, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});
test('タイトル由来の危険なパス・Windows予約名を保存IDに使わない', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'article-note-path-'));
  try {
    for (const articleId of ['../outside', 'CON', 'NUL', 'LPT1', 'has space', 'bad:name', '末尾.']) {
      await assert.rejects(saveWritingNote({ baseDir, site: 'fiction', articleId, analysisId: 'a1', markdown: '架空' }), /INVALID_NOTE_ID/);
    }
    assert.deepEqual(await readdir(baseDir), []);
  } finally { await rm(baseDir, { recursive: true, force: true }); }
});
test('保存先の子フォルダのシンボリックリンクを拒否する', { skip: process.platform === 'win32' ? 'Windows実機のリンク作成権限は別途確認' : false }, async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'article-note-link-'));
  const outside = await mkdtemp(join(tmpdir(), 'article-note-outside-'));
  try {
    await symlink(outside, join(baseDir, 'fiction'));
    await assert.rejects(saveWritingNote({ baseDir, site: 'fiction', articleId: 'article-1', analysisId: 'a1', markdown: '架空' }), /NOTE_PATH_NOT_DIRECTORY/);
    assert.deepEqual(await readdir(outside), []);
  } finally { await rm(baseDir, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});
