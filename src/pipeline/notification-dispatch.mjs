import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { atomicJSON, readJSON, tokyoDay } from '../operations/batches.mjs';
import { pipelineError } from './evaluate.mjs';
import { prepareHealthNotifications } from './health.mjs';
import { notificationAction } from './notifications.mjs';
import { refreshMorningUsageReport } from './manager.mjs';
import { runCommand } from './command.mjs';

const dispatchPrompt = '通知キューに未配信または配信確認待ちがあります。通知専用の既存手順に従って確認し、配信してください。あわせて .codex-runtime/pipeline/schedule.json と runs/*.json のメタデータだけを読み、enabledFrom以後の最初の実行について、開始・終了時刻、状態、処理件数、保存・同期件数、工程時間、評価使用量、失敗コードを報告してください。本文・記事ファイル・画像は開かず、取得・読取・評価・保存・同期も実行しないでください。';

export async function dispatchPendingNotifications({ cwd = process.cwd(), config, now = new Date(), runner = runCommand } = {}) {
  if (!config || config.model !== 'gpt-6-luna' || config.notificationMode !== 'luna_thread'
    || !/^[a-f0-9-]{36}$/.test(config.notificationThreadId ?? '') || typeof config.codexBinary !== 'string')
    throw pipelineError('INVALID_NOTIFICATION_DISPATCH_CONFIG');
  const runtime = join(cwd, '.codex-runtime/pipeline'), day = tokyoDay(now);
  const receiptPath = join(runtime, 'notification-dispatch', `${day}.json`);
  if (await readJSON(receiptPath)) return { status: 'already_queued', day };

  await refreshMorningUsageReport({ cwd, now });
  await prepareHealthNotifications({ cwd, now });
  const queue = await notificationAction('peek', { cwd, now });
  const count = queue.pendingCount + queue.claimed.length;
  if (!count) return { status: 'idle', day, pendingCount: 0, claimedCount: 0 };

  const result = await runner({ executable: config.codexBinary,
    args: ['queue', '--thread', config.notificationThreadId, '--message', dispatchPrompt], cwd, timeoutMs: 30_000 });
  if (result.code !== 0 || result.timedOut || result.outputLimit) throw pipelineError('NOTIFICATION_DISPATCH_FAILED');
  await mkdir(join(runtime, 'notification-dispatch'), { recursive: true, mode: 0o700 });
  await atomicJSON(receiptPath, { day, queuedAt: now.toISOString(), threadId: config.notificationThreadId,
    pendingCount: queue.pendingCount, claimedCount: queue.claimed.length });
  return { status: 'queued', day, pendingCount: queue.pendingCount, claimedCount: queue.claimed.length };
}
