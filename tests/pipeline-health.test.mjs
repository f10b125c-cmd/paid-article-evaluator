import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';import {join} from 'node:path';
import {prepareHealthNotifications} from '../src/pipeline/health.mjs';import {notificationAction} from '../src/pipeline/notifications.mjs';
async function setup(t,enabledFrom){const cwd=await mkdtemp('/private/tmp/pipeline-health-');t.after(()=>rm(cwd,{recursive:true,force:true}));const dir=join(cwd,'.codex-runtime/pipeline');await mkdir(dir,{recursive:true});if(enabledFrom)await writeFile(join(dir,'schedule.json'),JSON.stringify({enabledFrom}));return{cwd,dir}}
test('未開始の定期処理には異常通知を作らない',async t=>{for(const enabled of [undefined,'2026-10-18T14:00:00Z']){const f=await setup(t,enabled);assert.deepEqual(await prepareHealthNotifications({...f,now:new Date('2026-10-18T01:00:00Z')}),[])}});
test('3時間の起動記録欠落と6:30の朝集計欠落を独立監視し、重複させない',async t=>{
 const f=await setup(t,'2026-10-17T14:00:00Z'),now=new Date('2026-10-17T21:40:00Z');
 assert.equal((await prepareHealthNotifications({...f,now})).length,2);await prepareHealthNotifications({...f,now});
 assert.equal((await notificationAction('peek',f)).pendingCount,2);
 await writeFile(join(f.dir,'latest-run.json'),JSON.stringify({startedAt:'2026-10-17T21:00:00Z'}));await mkdir(join(f.dir,'morning'));await writeFile(join(f.dir,'morning/2026-10-18.json'),'{}');
 assert.deepEqual(await prepareHealthNotifications({...f,now}),[]);
});
test('前日以降に起動しておらず、最終活動から3時間以上なら両方を異常通知へ含める',async t=>{
 const f=await setup(t,'2026-10-15T14:00:00Z'),now=new Date('2026-10-18T12:00:00Z');
 await writeFile(join(f.dir,'latest-run.json'),JSON.stringify({startedAt:'2026-10-16T14:00:00Z',endedAt:'2026-10-16T14:10:00Z'}));
 await mkdir(join(f.dir,'runs'));await writeFile(join(f.dir,'runs','00000000-0000-4000-8000-000000000001.json'),JSON.stringify({runId:'00000000-0000-4000-8000-000000000001',status:'interrupted',startedAt:'2026-10-18T07:00:00Z',endedAt:'2026-10-18T07:02:00Z'}));
 assert.equal((await prepareHealthNotifications({...f,now})).length,2);
 const claimed=await notificationAction('claim',{...f,now});
 const stale=claimed.delivery.find(row=>row.id.startsWith('health-stale-'));
 assert.ok(stale);
 assert.match(stale.body,/前日（2026-10-17）以降/);
 assert.match(stale.body,/3時間以上空いています/);
 assert.match(stale.body,/前日（2026-10-17）以降に中断した実行記録があります（1件/);
});
