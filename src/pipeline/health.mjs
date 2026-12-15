import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readJSON, tokyoDay } from '../operations/batches.mjs';
import { enqueueNotification } from './notifications.mjs';
import { listInterruptedRuns } from './run-history.mjs';

export function pipelineHealthStatus({ schedule, latest, lastVerifiedAt, interruptedRuns = [], now = new Date() }) {
  const enabled = Date.parse(schedule?.enabledFrom);
  if (!Number.isFinite(enabled) || now.getTime() < enabled) return { enabled: false, activity: null, issues: [] };

  const dates = [latest?.startedAt, latest?.endedAt].map(Date.parse)
    .filter(value => Number.isFinite(value) && value <= now.getTime());
  const activity = Math.max(enabled, ...dates);
  const today = tokyoDay(now);
  const [year, month, day] = today.split('-').map(Number);
  const previousDay = new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10);
  const previousDayStart = Date.parse(`${previousDay}T00:00:00+09:00`);
  const lastStart = Date.parse(latest?.startedAt);
  const issues = [];
  if (!Number.isFinite(lastStart) || lastStart < previousDayStart)
    issues.push(`前日（${previousDay}）以降にパイプラインが起動した記録がありません。`);
  if (now.getTime() - activity >= 3 * 3600_000)
    issues.push(`最終実行の記録から3時間以上空いています（最後の活動：${new Date(activity).toISOString()}）。`);
  const verified = Date.parse(lastVerifiedAt);
  const syncReference = Number.isFinite(verified) && verified <= now.getTime() ? verified : enabled;
  const syncStale = now.getTime() - syncReference >= 30 * 3600_000;
  if (syncStale)
    issues.push(`D1同期の内容照合が30時間以上更新されていません（最終照合：${Number.isFinite(verified) ? new Date(verified).toISOString() : '記録なし'}）。`);
  const recentInterruptions = interruptedRuns.filter(run => {
    const started = Date.parse(run.startedAt);
    return Number.isFinite(started) && started >= previousDayStart && started <= now.getTime();
  });
  if (recentInterruptions.length) {
    const starts = recentInterruptions.map(run => new Date(run.startedAt).toLocaleString('ja-JP', {
      timeZone: 'Asia/Tokyo', hour12: false,
    })).join('、');
    issues.push(`前日（${previousDay}）以降に中断した実行記録があります（${recentInterruptions.length}件：${starts}）。`);
  }
  return { enabled: true, activity, previousDay, interruptedRuns: recentInterruptions, issues, syncStale };
}

// Called by the independent notification CLI, so a missing launchd/Node worker
// cannot silence its own alarm. Read metadata only; never run the pipeline here.
export async function prepareHealthNotifications({ cwd = process.cwd(), now = new Date() } = {}) {
  const directory = join(cwd, '.codex-runtime/pipeline');
  const schedule = await readJSON(join(directory, 'schedule.json'));
  const latest = await readJSON(join(directory, 'latest-run.json'));
  const manifest = await readJSON(join(cwd, '.codex-runtime/cloudflare/sync-manifest.json'), {});
  const today = tokyoDay(now), yesterdayStart = Date.parse(`${today}T00:00:00+09:00`) - 24 * 3600_000;
  const interruptedRuns = await listInterruptedRuns(directory, { from: yesterdayStart, through: now.getTime() });
  const health = pipelineHealthStatus({ schedule, latest, lastVerifiedAt: manifest._lastVerifiedAt, interruptedRuns, now });
  if (!health.enabled) return [];

  const day = tokyoDay(now), notices = [];
  // The morning notification contains the same health status; avoid a duplicate
  // fatal notification when its receipt is already queued for delivery.
  const morningPrepared = Boolean(await readJSON(join(directory, 'morning', `${day}.json`)));
  if (health.issues.length && (!morningPrepared || health.syncStale)) {
    const identity = health.syncStale ? `sync:${manifest._lastVerifiedAt ?? schedule?.enabledFrom}`
      : `${health.activity}:${health.previousDay}:${health.issues.join('|')}`;
    const key = createHash('sha256').update(identity)
      .digest('hex').slice(0, 24);
    notices.push({ id: `health-stale-${key}`, kind: 'fatal',
      body: `記事評価の実行監視：異常\n${health.issues.join('\n')}\n確認：${now.toISOString()}\n定期タスク・Node・Codexの起動状態と同期ログを確認してください。停止理由はまだ確定していません。` });
  }

  const morningDue = Date.parse(`${day}T06:30:00+09:00`);
  if (now.getTime() >= morningDue && enabledAtOrBefore(schedule, morningDue)
    && !morningPrepared)
    notices.push({ id: `health-morning-${day}`, kind: 'fatal', body:
      `記事評価の朝報告監視：${day} 06:30以降も、当日の集計記録がありません。\n確認：${now.toISOString()}\n管理処理の起動状態とログを確認してください。本文取得・評価・同期はこの通知処理では実行していません。` });

  for (const notice of notices) await enqueueNotification({ ...notice, cwd, now });
  return notices.map(notice => notice.id);
}

function enabledAtOrBefore(schedule, timestamp) {
  const enabled = Date.parse(schedule?.enabledFrom);
  return Number.isFinite(enabled) && enabled <= timestamp;
}
