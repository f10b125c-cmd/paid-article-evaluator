import { readFile, rename, writeFile, mkdir, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

const baseKeys = ['version', 'preferredArticlePriceJPY', 'maxArticlePriceJPY', 'comparisonSettingsComplete'];
const settingKeys = [...baseKeys, 'knownKnowledgeDeclared', 'knownKnowledge', 'learningGapsDeclared', 'learningGaps'];
const priorities = new Set(['highest', 'next', 'future']);
const cleanText = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max;

export function comparisonSettingsComplete(settings) {
  return settings.knownKnowledgeDeclared === true && settings.learningGapsDeclared === true
    && Number.isInteger(settings.preferredArticlePriceJPY) && Number.isInteger(settings.maxArticlePriceJPY)
    && settings.preferredArticlePriceJPY >= 0 && settings.maxArticlePriceJPY >= settings.preferredArticlePriceJPY;
}

export function normalizeProjectSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_SETTINGS');
  const legacy = Object.keys(value).length === baseKeys.length && baseKeys.every(key => Object.hasOwn(value, key));
  if (!legacy && (Object.keys(value).length !== settingKeys.length || !settingKeys.every(key => Object.hasOwn(value, key))))
    throw new Error('INVALID_SETTINGS');
  const settings = legacy ? { ...value, knownKnowledgeDeclared: false, knownKnowledge: [],
    learningGapsDeclared: false, learningGaps: [] } : structuredClone(value);
  if (!Number.isInteger(settings.version) || settings.version < 1 || typeof settings.comparisonSettingsComplete !== 'boolean'
    || !Number.isInteger(settings.preferredArticlePriceJPY) || settings.preferredArticlePriceJPY < 0
    || !Number.isInteger(settings.maxArticlePriceJPY) || settings.maxArticlePriceJPY < settings.preferredArticlePriceJPY
    || typeof settings.knownKnowledgeDeclared !== 'boolean' || !Array.isArray(settings.knownKnowledge)
    || settings.knownKnowledge.length > 100 || settings.knownKnowledge.some(item => !cleanText(item, 300))
    || typeof settings.learningGapsDeclared !== 'boolean' || !Array.isArray(settings.learningGaps)
    || settings.learningGaps.length > 200 || settings.learningGaps.some(gap => !gap || typeof gap !== 'object'
      || Object.keys(gap).length !== 2 || !priorities.has(gap.priority) || !cleanText(gap.item, 300))
    || !settings.knownKnowledgeDeclared && settings.knownKnowledge.length
    || !settings.learningGapsDeclared && settings.learningGaps.length
    || new Set(settings.knownKnowledge.map(item => item.trim())).size !== settings.knownKnowledge.length
    || new Set(settings.learningGaps.map(gap => `${gap.priority}\n${gap.item.trim()}`)).size !== settings.learningGaps.length)
    throw new Error('INVALID_SETTINGS');
  settings.knownKnowledge = settings.knownKnowledge.map(item => item.trim());
  settings.learningGaps = settings.learningGaps.map(gap => ({ priority: gap.priority, item: gap.item.trim() }));
  settings.comparisonSettingsComplete = legacy ? value.comparisonSettingsComplete : comparisonSettingsComplete(settings);
  return settings;
}

export function updateComparisonSettings(current, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).length !== 4
    || !['knownKnowledgeDeclared', 'knownKnowledge', 'learningGapsDeclared', 'learningGaps'].every(key => Object.hasOwn(input, key)))
    throw new Error('INVALID_SETTINGS');
  return normalizeProjectSettings({ ...normalizeProjectSettings(current), ...input,
    version: normalizeProjectSettings(current).version + 1 });
}

export function projectComparisonPromptData(settings) {
  const value = normalizeProjectSettings(settings);
  return {
    knownKnowledgeDeclared: value.knownKnowledgeDeclared,
    knownKnowledge: value.knownKnowledgeDeclared ? value.knownKnowledge : null,
    learningGapsDeclared: value.learningGapsDeclared,
    learningGaps: value.learningGapsDeclared ? value.learningGaps : null,
    f1PriorityRule: 'F1はpriority=highestの課題を現在の最優先として判断し、next/futureは現在課題と同じ優先度として扱わない。',
    comparisonRule: 'F4とPO2は各knownKnowledge/learningGaps項目と無料部分・提供予定を個別に照合する。登録内容の項目名を理由に示し、未登録(null)と本人回答の「なし」(declared=trueかつ空配列)を区別する。',
  };
}

export async function readProjectSettings(path) {
  return normalizeProjectSettings(JSON.parse(await readFile(path, 'utf8')));
}

export async function writeProjectSettings(path, settings) {
  const value = normalizeProjectSettings(settings);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, path);
  } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  return value;
}
