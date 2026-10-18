import test from 'node:test';import assert from 'node:assert/strict';
import {registerLaunchAgent} from '../src/pipeline/launchd.mjs';
test('同じ定義の再登録は起動日時を変えず、実行中の別定義を上書きしない',async()=>{
 for(const matches of [true,false]){let copied=false;const args=[];const options={artifact:'candidate',destination:'installed',uid:501,runner:async o=>{args.push(o.args);return{code:0}},read:async p=>p==='candidate'?'new':matches?'new':'old',copy:async()=>{copied=true}};
  if(matches)assert.equal((await registerLaunchAgent(options)).alreadyRegistered,true);
  else await assert.rejects(registerLaunchAgent(options),/LAUNCHD_ALREADY_REGISTERED_DIFFERENT/);
  assert.equal(copied,false);assert.equal(args.length,1);
 }
});
test('未登録のときだけplistを置いてbootstrapし、失敗を成功にしない',async()=>{
 for(const code of [0,1]){let copied=false;const options={artifact:'candidate',destination:'installed',uid:501,runner:async o=>({code:o.args[0]==='print'?113:code}),copy:async()=>{copied=true}};
  if(code)await assert.rejects(registerLaunchAgent(options),/LAUNCHD_BOOTSTRAP_FAILED/);else assert.equal((await registerLaunchAgent(options)).alreadyRegistered,false);
  assert.equal(copied,true);
 }
});
