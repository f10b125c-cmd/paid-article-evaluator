import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, copyFile, readdir, rm, cp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { evaluateStaged, saveEvaluated, evaluationIdentity, classifyEvaluationFailure } from '../src/pipeline/evaluate.mjs';
import { runCommand } from '../src/pipeline/command.mjs';
import { pipelineInput } from './fixtures/pipeline-input.mjs';
import { validateAndBuildReport } from '../src/reports/codex-report.mjs';
import { completeCodexReport, saveCodexReport } from '../src/reports/report-store.mjs';

test('保存済み部分評価の未確認範囲が残るときは再採点せず、読取再試行用の理由を返す', async t => {
 for (const mode of ['scope','images']) {
  const f=await setup(t),settings=JSON.parse(await readFile(join(f.cwd,'config/project-evaluation.json')));
  const input=pipelineInput(evaluationIdentity(f.staged));input.source.scopeStatus='partial';
  await saveCodexReport({input,settings,baseDir:join(f.cwd,'.app-data')});
  if(mode==='scope')f.staged.coverage='partial_visible_text';
  else f.staged.images[0]={ordinal:0,captureStatus:'unavailable'};
  await writeFile(f.stagedPath,JSON.stringify(f.staged));let calls=0;
  await assert.rejects(evaluateStaged({...f,runner:async()=>{calls++;throw Error('must not call model')}}),{code:mode==='scope'?'PUBLIC_SCOPE_UNCONFIRMED':'PUBLIC_IMAGES_UNCONFIRMED'});
  assert.equal(calls,0);
 }
});

test('新規記事でも公開範囲または画像が未確認なら、モデルを呼ぶ前に評価を止める', async t => {
 for (const mode of ['scope', 'images']) {
  const f = await setup(t);
  if (mode === 'scope') f.staged.coverage = 'partial_visible_text';
  else f.staged.images[0] = { ordinal: 0, captureStatus: 'unavailable' };
  await writeFile(f.stagedPath, JSON.stringify(f.staged));
  let calls = 0;
  await assert.rejects(evaluateStaged({ ...f, runner: async () => { calls++; throw Error('model must not run'); } }),
    { code: mode === 'scope' ? 'PUBLIC_SCOPE_UNCONFIRMED' : 'PUBLIC_IMAGES_UNCONFIRMED' });
  assert.equal(calls, 0);
 }
});

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1kAAAAASUVORK5CYII=','base64');
async function setup(t) {
 const cwd=await mkdtemp(join(tmpdir(),'evaluation-test-'));t.after(()=>rm(cwd,{recursive:true,force:true}));
 const url='https://note.com/test/n/article',articleId=createHash('sha256').update('note\n'+url).digest('hex');
 const dir=join(cwd,'.codex-runtime/staging',articleId);await mkdir(dir,{recursive:true});await mkdir(join(cwd,'config'));
 for(const file of ['evaluation-prompt.md','evaluation-output.schema.json','project-evaluation.json','pipeline.json'])await copyFile(join('config',file),join(cwd,'config',file));
 const staged={status:'staged',boundaryConfirmed:true,site:'note',url,articleId,title:'架空資料',observedAt:new Date().toISOString(),coverage:'scoped_visible_text',blocks:['架空資料の無料部分。'],priceLabels:['¥1,980'],imageCount:1,images:[{ordinal:0,captureStatus:'captured',parts:[{file:'image-000-000.png'},{file:'image-000-001.png'}]}]};
 await writeFile(join(dir,'article.json'),JSON.stringify(staged));for(const p of staged.images[0].parts)await writeFile(join(dir,p.file),png);
 return{cwd,staged,stagedPath:join(dir,'article.json')};
}
function modelRunner(transform=x=>x) {return async({args,input})=>{
 assert.ok(args.includes('--ephemeral'));assert.equal(args[args.indexOf('-s')+1],'read-only');assert.equal(args[args.indexOf('-m')+1],'gpt-6-luna');assert.ok(args.includes('--ignore-user-config'));
 const data=JSON.parse(input.split('<article_data>\n')[1].split('\n</article_data>')[0]);
 const value=transform(pipelineInput(data.identity));await writeFile(args[args.indexOf('-o')+1],JSON.stringify(value));
 return{code:0,elapsedMs:100,stderr:'',stdout:JSON.stringify({type:'thread.started',thread_id:'fresh-test-id'})+'\n'+JSON.stringify({type:'turn.completed',usage:{input_tokens:1200,output_tokens:1000}})};
};}
test('全PNGパートを渡し、入力メタ情報を維持した20軸JSONと使用量だけを保存する',async t=>{
 const f=await setup(t);let images;
 const runner=async options=>{images=options.args.filter((arg,i)=>options.args[i-1]==='-i');return modelRunner()(options)};
 const result=await evaluateStaged({...f,runner});assert.equal(images.length,2);assert.equal(result.metrics.attachedImages,2);assert.equal(result.metrics.usage.input_tokens,1200);
 const input=JSON.parse(await readFile(result.inputPath));assert.equal(input.source.unreadImageCount,0);assert.equal(Object.values(input.axes).flatMap(g=>Object.keys(g)).length,20);assert.equal(input.purchasedContentRead,false);assert.equal(result.publicComplete,true);
 assert.equal((await readdir(join(f.cwd,'.codex-runtime/incoming'))).length,1);
});
test('P3の評価入力は既知知識・優先度つき学習課題を渡し、F4とPO2を個別比較させる',async t=>{
 const f=await setup(t);let comparison;
 const runner=async options=>{
  const json=JSON.parse(options.input.split('<article_data>\n')[1].split('\n</article_data>')[0]);
  comparison=json.projectComparisonSettings;
  assert.equal(comparison.knownKnowledgeDeclared,true);
  assert.ok(comparison.knownKnowledge.includes('家計管理の基礎（家計の把握・節約・固定費の見直し）'));
  assert.equal(comparison.learningGaps.filter(gap=>gap.priority==='highest').length,8);
  assert.ok(comparison.learningGaps.some(gap=>gap.priority==='next'&&gap.item.includes('家計・投資')));
  assert.match(options.input,/F1はpriority=highest/);
  assert.match(options.input,/F4とPO2は各登録項目/);
  return modelRunner(value=>{
   value.axes.F.F4.reason='根拠：記事の説明にはXのプロフィール例が含まれている。\n採点理由：登録済みの学習課題「スピの X アカウント：プロフィール」と照合すると、最優先項目に一部対応する。\n不足・留保：既知知識の家計管理や新NISAと直接比較する内容ではない。';
   value.paidOfferChecks.PO2=false;
   return value;
  })(options);
 };
 const result=await evaluateStaged({...f,runner});
 const evaluated=JSON.parse(await readFile(result.inputPath));
 assert.equal(evaluated.axes.F.F4.score,2);
 assert.equal(evaluated.paidOfferChecks.PO2,false);
 assert.ok(comparison.knownKnowledge.length>0);
});
test('モデルが記事ID・URL・観測範囲を変えても、保存前に取得済みの正規値へ戻し差分項目だけ記録する',async t=>{
 for(const [mutate,field] of [[x=>({...x,article:{...x.article,url:'https://note.com/other/n/article'}}),'article'],[x=>({...x,source:{...x.source,priceJPY:1}}),'source']]){
  const f=await setup(t),result=await evaluateStaged({...f,runner:modelRunner(mutate)});
  const input=JSON.parse(await readFile(result.inputPath));
  assert.equal(input.article.url,f.staged.url);assert.equal(input.source.priceJPY,1980);
  assert.deepEqual(result.metrics.identityMismatches,[field]);
  assert.deepEqual(JSON.parse(await readFile(join(f.cwd,'.codex-runtime/pipeline/evaluations',`${result.id}.json`))).identityMismatches,[field]);
 }
});
test('添付できない画像と部分本文を確認済みにせず、曖昧な価格を推測しない',()=>{
 const input={status:'staged',boundaryConfirmed:true,site:'tips',url:'https://tips.jp/u/test/a/article',articleId:'a'.repeat(64),title:'例',observedAt:new Date().toISOString(),coverage:'partial_visible_text',blocks:['一部'],priceLabels:['¥980','¥1,980'],imageCount:2,images:[{captureStatus:'captured',parts:[{}]},{captureStatus:'unavailable'}]};
 const identity=evaluationIdentity(input);assert.equal(identity.source.scopeStatus,'partial');assert.equal(identity.source.unreadImageCount,1);assert.equal(identity.source.mediaImpact,'unknown');assert.equal(identity.source.priceJPY,null);assert.equal(identity.source.currency,null);
});
test('利用枠・認証・モデル不一致を再試行可能な一般失敗と区別する',()=>{
 for(const[text,code]of[['429 rate limit','USAGE_LIMIT'],['401 unauthorized','AUTHENTICATION'],['model is not supported','MODEL_UNAVAILABLE'],['other','EVALUATION_FAILED']])assert.equal(classifyEvaluationFailure({stdout:text,stderr:''}),code);
 assert.equal(classifyEvaluationFailure({stdout:'',stderr:'',timedOut:true}),'EVALUATION_TIMEOUT');
});
test('モデルによるコマンド呼出しを検出した出力を採用しない',async t=>{
 const f=await setup(t);const runner=async opts=>{const result=await modelRunner()(opts);result.stdout+='\n'+JSON.stringify({type:'item.completed',item:{type:'command_execution'}});return result;};
 await assert.rejects(evaluateStaged({...f,runner}),{code:'EVALUATOR_USED_TOOLS'});
});
test('見出し不正の評価を保存へ渡さず、直近の拒否JSONを診断用に保持する',async t=>{
 const f=await setup(t);
 const runner=modelRunner(value=>({...value,reportMarkdown:value.reportMarkdown.replace('## 良かった点','## 1. 良かった点')}));
 await assert.rejects(evaluateStaged({...f,runner}),/INVALID_CONTENT/);
 assert.deepEqual(await readdir(join(f.cwd,'.codex-runtime/incoming')),[]);
 assert.equal((await readdir(join(f.cwd,'.codex-runtime/pipeline/evaluations'))).filter(name=>name.endsWith('-rejected.json')).length,1);
});
test('子プロセスを時間上限で終了させ、上限終了を記録する',async()=>{
 const result=await runCommand({executable:process.execPath,args:['-e','setTimeout(()=>{},10000)'],timeoutMs:80});assert.equal(result.timedOut,true);assert.ok(result.elapsedMs<5000);
});
test('保存済みJSONだけで三ファイル完了とせず、不足Markdownを再採点なしで修復へ回す',async t=>{
 const f=await setup(t);const settings=JSON.parse(await readFile(join(f.cwd,'config/project-evaluation.json')));
 const report=validateAndBuildReport(pipelineInput(evaluationIdentity(f.staged,{id:'existing-report'})),settings);
 await mkdir(join(f.cwd,'.app-data/reports'),{recursive:true});await writeFile(join(f.cwd,'.app-data/reports/existing-report.json'),JSON.stringify(report));
 const result=await evaluateStaged({...f,runner:async()=>{throw Error('model must not run')}});
 assert.equal(result.repairOnly,true);assert.equal(result.id,'existing-report');assert.equal(result.status,'evaluated');
 const input=JSON.parse(await readFile(result.inputPath));assert.equal('scores'in input,false);assert.deepEqual(input.axes,report.axes);
});
test('評価中に変更された部分評価を、評価開始後の指紋で上書きしない',async t=>{
 const f=await setup(t),settings=JSON.parse(await readFile(join(f.cwd,'config/project-evaluation.json')));
 const input=pipelineInput(evaluationIdentity(f.staged,{id:'existing-partial'}));
 input.source={...input.source,scopeStatus:'partial'};
 const oldReport=validateAndBuildReport(input,settings),oldText=JSON.stringify(oldReport);
 const reportPath=join(f.cwd,'.app-data/reports/existing-partial.json');
 await mkdir(join(f.cwd,'.app-data/reports'),{recursive:true});await writeFile(reportPath,oldText);
 const changedText=JSON.stringify({...oldReport,summary:'別の処理が途中で更新した部分評価。'});
 const runner=async options=>{await writeFile(reportPath,changedText);return modelRunner()(options)};
 const evaluation=await evaluateStaged({...f,runner});
 assert.equal(evaluation.expectedSha256,createHash('sha256').update(oldText).digest('hex'));
 const evaluated=JSON.parse(await readFile(evaluation.inputPath));
 await assert.rejects(completeCodexReport({input:evaluated,settings,expectedSha256:evaluation.expectedSha256,baseDir:join(f.cwd,'.app-data')}),/REPORT_REVISION_STALE/);
 assert.equal(await readFile(reportPath,'utf8'),changedText);
});

async function prepareRepair(t) {
 const f=await setup(t),settings=JSON.parse(await readFile(join(f.cwd,'config/project-evaluation.json')));
 const saved=await saveCodexReport({input:pipelineInput(evaluationIdentity(f.staged,{id:'repair-report'})),settings,baseDir:join(f.cwd,'.app-data')});
 await rm(saved.notePath);await rm(saved.evaluationPath);
 await cp('src',join(f.cwd,'src'),{recursive:true});await mkdir(join(f.cwd,'scripts'));
 await copyFile('scripts/save-codex-report.mjs',join(f.cwd,'scripts/save-codex-report.mjs'));
 const evaluation=await evaluateStaged({...f,runner:async()=>{throw Error('model must not run')}});
 return{...f,saved,evaluation};
}
test('修復を既存CLIまで通し、保存JSONを再計算せず三ファイルを揃える',async t=>{
 const f=await prepareRepair(t),before=await readFile(f.saved.reportPath,'utf8');
 const result=await saveEvaluated({evaluation:f.evaluation,cwd:f.cwd});
 assert.equal(result.status,'repaired');assert.equal(await readFile(f.saved.reportPath,'utf8'),before);
 assert.ok((await readFile(f.saved.evaluationPath,'utf8')).includes(f.staged.url));assert.ok((await readFile(f.saved.notePath,'utf8')).length>0);
 await assert.rejects(readFile(f.stagedPath),{code:'ENOENT'});await assert.rejects(readFile(f.evaluation.inputPath),{code:'ENOENT'});
});
test('修復の読取後にJSONが変わればCLIが拒否し、不足Markdownを古い内容で作らない',async t=>{
 const f=await prepareRepair(t),changed=JSON.stringify({...f.saved.report,summary:'修復待ちの間に変更された評価。'});
 await writeFile(f.saved.reportPath,changed);
 await assert.rejects(saveEvaluated({evaluation:f.evaluation,cwd:f.cwd}),{code:'REPORT_REVISION_STALE'});
 assert.equal(await readFile(f.saved.reportPath,'utf8'),changed);
 await assert.rejects(readFile(f.saved.evaluationPath),{code:'ENOENT'});await assert.rejects(readFile(f.saved.notePath),{code:'ENOENT'});
 assert.ok((await readFile(f.stagedPath,'utf8')).length>0);
});
test('クエリ付きの旧stagingはモデル呼出し前に拒否して再stageを必要とする',async t=>{
 const f=await setup(t),staged={...f.staged,url:f.staged.url+'?utm_source=trial'};
 staged.articleId=createHash('sha256').update('note\n'+staged.url).digest('hex');
 const dir=join(f.cwd,'.codex-runtime/staging',staged.articleId);await mkdir(dir);
 await writeFile(join(dir,'article.json'),JSON.stringify(staged));
 await assert.rejects(evaluateStaged({cwd:f.cwd,stagedPath:join(dir,'article.json'),runner:async()=>{throw Error('model must not run')}}),{code:'NON_CANONICAL_STAGED_URL'});
});
test('記事・モデル本文中の429や401を認証・利用枠エラーとして扱わない',()=>{
 const stdout=JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'HTTP 429 rate limit / 401 unauthorized を解説する記事'}});
 assert.equal(classifyEvaluationFailure({stdout,stderr:''}),'EVALUATION_FAILED');
 assert.equal(classifyEvaluationFailure({stdout:stdout+'\n'+JSON.stringify({type:'turn.failed',error:{message:'401 unauthorized'}}),stderr:''}),'AUTHENTICATION');
});
test('Web検索を明示的に無効にし、直接型のツール使用イベントも拒否する',async t=>{
 const f=await setup(t);const runner=async opts=>{
  assert.equal(opts.args[opts.args.indexOf('-c')+1],'web_search="disabled"');
  const result=await modelRunner()(opts);result.stdout+='\n'+JSON.stringify({type:'tool_call'});return result;
 };
 await assert.rejects(evaluateStaged({...f,runner}),{code:'EVALUATOR_USED_TOOLS'});
});
test('空のMarkdownも更新ロック下で復元し、保存JSONを維持する',async t=>{
 const f=await prepareRepair(t),before=await readFile(f.saved.reportPath,'utf8');
 await writeFile(f.saved.notePath,'');await writeFile(f.saved.evaluationPath,'');
 await saveEvaluated({evaluation:f.evaluation,cwd:f.cwd});
 assert.ok((await readFile(f.saved.notePath,'utf8')).length>0);
 assert.ok((await readFile(f.saved.evaluationPath,'utf8')).includes(f.staged.url));
 assert.equal(await readFile(f.saved.reportPath,'utf8'),before);
});
test('修復も既存の更新ロックを尊重し、ロックや不足ファイルを変更しない',async t=>{
 const f=await prepareRepair(t),dir=join(f.cwd,'.app-data/report-revision-locks');
 await mkdir(dir,{recursive:true});const path=join(dir,'repair-report.lock');await writeFile(path,'other owner');
 await assert.rejects(saveEvaluated({evaluation:f.evaluation,cwd:f.cwd}),{code:'REPORT_REVISION_IN_PROGRESS'});
 assert.equal(await readFile(path,'utf8'),'other owner');
 await assert.rejects(readFile(f.saved.notePath),{code:'ENOENT'});await assert.rejects(readFile(f.saved.evaluationPath),{code:'ENOENT'});
});

test('本文が公開画像のみでも実PNGを添付して評価し、内容が空ならモデルへ渡さない',async t=>{
 const f=await setup(t);f.staged.blocks=[];await writeFile(f.stagedPath,JSON.stringify(f.staged));
 const result=await evaluateStaged({...f,runner:modelRunner()});assert.equal(result.metrics.attachedImages,2);assert.equal(result.publicComplete,true);
 f.staged.images=[];f.staged.imageCount=0;await writeFile(f.stagedPath,JSON.stringify(f.staged));
 await assert.rejects(evaluateStaged({...f,runner:async()=>{throw Error('model must not run')}}),/STAGING_SCOPE_UNCONFIRMED/);
});
