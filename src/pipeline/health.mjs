import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readJSON, tokyoDay } from '../operations/batches.mjs';
import { enqueueNotification } from './notifications.mjs';

// Called by the independent notification CLI, so a missing launchd/Node worker
// cannot silence its own alarm. Read metadata only; never run the pipeline here.
export async function prepareHealthNotifications({cwd=process.cwd(),now=new Date()}={}) {
 const directory=join(cwd,'.codex-runtime/pipeline');
 const schedule=await readJSON(join(directory,'schedule.json'));
 const enabled=Date.parse(schedule?.enabledFrom);
 if(!Number.isFinite(enabled)||now.getTime()<enabled)return [];
 const latest=await readJSON(join(directory,'latest-run.json'));
 const dates=[latest?.startedAt,latest?.endedAt].map(Date.parse).filter(value=>Number.isFinite(value)&&value<=now.getTime());
 const activity=Math.max(enabled,...dates), notices=[];
 if(now.getTime()-activity>=3*3600_000) {
  const key=createHash('sha256').update(new Date(activity).toISOString()).digest('hex').slice(0,24);
  notices.push({id:`health-stale-${key}`,kind:'fatal',body:`記事評価の起動監視：3時間以上、新しい実行記録がありません。\n確認：${now.toISOString()}\n最後の活動：${new Date(activity).toISOString()}\nlaunchd・Node・Macの起動状態を確認してください。記録の欠落であり、停止理由はまだ確定していません。`});
 }
 const local=new Date(now.getTime()+9*3600_000),day=tokyoDay(now);
 const morningDue=Date.parse(`${day}T06:30:00+09:00`);
 if(local.getUTCHours()>=6 && now.getTime()>=morningDue && enabled<=morningDue
  && !await readJSON(join(directory,'morning',`${day}.json`)))
  notices.push({id:`health-morning-${day}`,kind:'fatal',body:`記事評価の朝報告監視：${day} 06:30以降も、当日の集計記録がありません。\n確認：${now.toISOString()}\n管理処理の起動状態とログを確認してください。本文取得・評価・同期はこの通知処理では実行していません。`});
 for(const notice of notices)await enqueueNotification({...notice,cwd,now});
 return notices.map(notice=>notice.id);
}
