import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tokyoDay } from '../operations/batches.mjs';

const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

export async function usageLimitSummary({ runsDir, now = new Date(), since = new Date(now.getTime() - 24 * 3600_000) }) {
  let names;
  try { names = (await readdir(runsDir)).filter(name => /^[a-f0-9-]{36}\.json$/.test(name)); }
  catch (error) { if (error.code === 'ENOENT') return { events: [], days: {} }; throw error; }

  const days = {}, events = [];
  for (const name of names) {
    let run;
    try { run = JSON.parse(await readFile(join(runsDir, name), 'utf8')); }
    catch { continue; }
    for (const article of run.articles ?? []) for (const attempt of article.evaluationAttempts ?? []) {
      const timestamp = attempt.observedAt ?? article.startedAt ?? run.endedAt ?? run.startedAt;
      const time = Date.parse(timestamp ?? '');
      if (!Number.isFinite(time) || time > now.getTime()) continue;
      const day = tokyoDay(new Date(time));
      const totals = days[day] ??= { inputTokens: 0, outputTokens: 0, inputSamples: 0, outputSamples: 0, attempts: 0 };
      totals.attempts++;
      const input = tokenCount(attempt.usage?.input_tokens), output = tokenCount(attempt.usage?.output_tokens);
      if (input !== null) { totals.inputTokens += input; totals.inputSamples++; }
      if (output !== null) { totals.outputTokens += output; totals.outputSamples++; }
      if (attempt.failureClass === 'USAGE_LIMIT' && time >= since.getTime()) {
        events.push({ timestamp: new Date(time).toISOString(), day, legacyTimestamp: !attempt.observedAt });
      }
    }
  }
  events.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return { events, days };
}

const jstTime = value => `${new Date(Date.parse(value) + 9 * 3600_000).toISOString().slice(0, 19).replace('T', ' ')} JST`;
function formatDayTotals(day, totals) {
  if (!totals || (!totals.inputSamples && !totals.outputSamples))
    return `当日累計：入力・出力トークンはCLIから取得できず`;
  const input = totals.inputSamples ? totals.inputTokens.toLocaleString('en-US') : '不明';
  const output = totals.outputSamples ? totals.outputTokens.toLocaleString('en-US') : '不明';
  const missing = totals.attempts - Math.min(totals.inputSamples, totals.outputSamples);
  const suffix = missing > 0 ? `（usage未返却の試行${missing}件を除く記録分）` : '';
  return `${day}の累計：入力 ${input} / 出力 ${output} tokens${suffix}`;
}

export function formatUsageLimitSummary(summary) {
  if (!summary.events.length) return 'USAGE_LIMIT（直近24時間）：発生なし';
  const byDay = new Map();
  for (const event of summary.events) {
    const list = byDay.get(event.day) ?? [];
    list.push(event);
    byDay.set(event.day, list);
  }
  const lines = [...byDay].map(([day, events]) => {
    const times = events.map(event => `${jstTime(event.timestamp)}${event.legacyTimestamp ? '（時刻は旧ログから推定）' : ''}`).join('、');
    return `- ${times}／${formatDayTotals(day, summary.days[day])}`;
  });
  return `USAGE_LIMIT（直近24時間）\n${lines.join('\n')}`;
}
