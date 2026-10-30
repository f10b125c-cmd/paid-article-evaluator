import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleRequest } from '../src/app/server.mjs';
import { normalizeProjectSettings, projectComparisonPromptData, updateComparisonSettings } from '../src/project/project-settings.mjs';

const base = { version: 1, preferredArticlePriceJPY: 2000, maxArticlePriceJPY: 3000, comparisonSettingsComplete: false,
  knownKnowledgeDeclared: false, knownKnowledge: [], learningGapsDeclared: false, learningGaps: [] };

test('初期比較設定に指定された既知知識と優先度つき学習課題を1項目ずつ登録する', async () => {
  const settings = normalizeProjectSettings(JSON.parse(await readFile('config/project-evaluation.json', 'utf8')));
  assert.equal(settings.comparisonSettingsComplete, true);
  assert.equal(settings.knownKnowledgeDeclared, true);
  assert.equal(settings.knownKnowledge.length, 6);
  assert.equal(settings.learningGaps.filter(gap => gap.priority === 'highest').length, 8);
  assert.equal(settings.learningGaps.filter(gap => gap.priority === 'next').length, 1);
  assert.equal(settings.learningGaps.filter(gap => gap.priority === 'future').length, 4);
  assert.ok(settings.learningGaps.find(gap => gap.item.includes('スピ特有の NG 表現')));
});

test('既知知識の未回答と、登録済みで「なし」の違いを保持して比較設定の完了を判定する', () => {
  const blank = normalizeProjectSettings(base);
  assert.equal(blank.knownKnowledgeDeclared, false);
  assert.equal(blank.comparisonSettingsComplete, false);
  assert.equal(projectComparisonPromptData(blank).knownKnowledge, null);
  const none = updateComparisonSettings(blank, { knownKnowledgeDeclared: true, knownKnowledge: [],
    learningGapsDeclared: true, learningGaps: [] });
  assert.equal(none.knownKnowledgeDeclared, true);
  assert.deepEqual(none.knownKnowledge, []);
  assert.equal(none.comparisonSettingsComplete, true);
  const prompt = projectComparisonPromptData(none);
  assert.deepEqual(prompt.knownKnowledge, []);
});

test('比較設定は項目を個別に保持し、学習課題の優先度をF1用に明示する', () => {
  const saved = updateComparisonSettings(base, { knownKnowledgeDeclared: true, knownKnowledge: ['家計管理', '新NISA'],
    learningGapsDeclared: true, learningGaps: [{ priority: 'highest', item: 'スピXのプロフィール' },
      { priority: 'future', item: 'TikTokの基礎' }] });
  assert.equal(saved.comparisonSettingsComplete, true);
  const prompt = projectComparisonPromptData(saved);
  assert.deepEqual(prompt.knownKnowledge, ['家計管理', '新NISA']);
  assert.deepEqual(prompt.learningGaps.map(item => item.priority), ['highest', 'future']);
  assert.match(prompt.f1PriorityRule, /priority=highest/);
  assert.match(prompt.comparisonRule, /F4とPO2/);
});

test('比較設定の重複・不正な優先度・空欄を拒否する', () => {
  assert.throws(() => normalizeProjectSettings({ ...base, knownKnowledge: ['家計', ' 家計 '] }), /INVALID_SETTINGS/);
  assert.throws(() => normalizeProjectSettings({ ...base, learningGaps: [{ priority: 'urgent', item: '課題' }] }), /INVALID_SETTINGS/);
  assert.throws(() => normalizeProjectSettings({ ...base, knownKnowledgeDeclared: false, knownKnowledge: ['残存値'] }), /INVALID_SETTINGS/);
});

test('画面用APIから設定を取得・保存し、バージョンと完了判定を更新する', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'project-settings-api-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const settingsPath = join(dir, 'project-evaluation.json');
  await writeFile(settingsPath, JSON.stringify(base));
  const invoke = async (method, body = '') => {
    let status = 200, text = '';
    const response = { setHeader() {}, writeHead(code) { status = code; }, end(value = '') { text = String(value); } };
    await handleRequest({ method, url: '/api/project-settings', headers: { host: 'localhost:4173',
      ...(method === 'POST' ? { origin: 'http://localhost:4173', 'content-type': 'application/json' } : {}) },
      text: async () => body }, response, join(dir, 'data'), settingsPath);
    return { status, body: JSON.parse(text) };
  };
  const loaded = (await invoke('GET')).body;
  assert.equal(loaded.knownKnowledgeDeclared, false);
  const response = await invoke('POST', JSON.stringify({ knownKnowledgeDeclared: true,
    knownKnowledge: ['家計管理の基礎', '新NISA の仕組み'], learningGapsDeclared: true,
    learningGaps: [{ priority: 'highest', item: 'プロフィール設計' }] }));
  assert.equal(response.status, 200);
  const saved = response.body;
  assert.equal(saved.version, 2);
  assert.equal(saved.comparisonSettingsComplete, true);
  assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')).knownKnowledge, ['家計管理の基礎', '新NISA の仕組み']);
});
