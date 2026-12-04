// 中文伪代码：两种循环共用线上口径整理器，验证最终答案、证据和提交取消边界。
import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {setup,restore,calls,answer,readCode,deferred} from './comparison-fixture.mjs';
after(restore);

test('SDK 与线上基线在相同真实比较工具链中保留同一口径附注及原始回执',async()=>{
 const results=[];
 for(const sdk of [false,true]){
  const h=await setup([calls(readCode),answer('这些数值不能证明恢复。')],{sdk});
  try{
   const turn=await h.agent.ask('比较路由指标');assert.equal(turn.status,'completed',turn.error);
   assert.ok(turn.answer.includes('本轮比较指标口径'));assert.equal(turn.presentation.bindings.length,1);
   results.push({answer:turn.answer,http:turn.events.filter(e=>e.type==='http').map(e=>e.value.response),calls:h.requests.length});
   if(sdk)assert.ok((await readFile(h.agent.sdk.sessionFile,'utf8')).includes('comparisonDefinitions'));
  }finally{await h.close();}
 }
 assert.deepEqual(results[0],results[1]);
});

test('SDK 准备时取消保存 cancelled，原子提交点期间取消遵循已提交结果',async t=>{
 for(const phase of ['prepare','commit'])await t.test(phase,{timeout:5000},async st=>{
  const started=deferred(),release=deferred();let count=0;
  st.after(()=>release.resolve());
  // 首次写入是新建空会话；在第一轮回答的保存边界注入取消。
  const wait=async()=>{if(++count===2){started.resolve();await release.promise;}};
  const h=await setup([calls(readCode),answer('已取得数据。')],{sdk:true,...(phase==='prepare'?{onWrite:wait}:{onRename:wait})});
  try{
   const pending=h.agent.ask('取消边界');await started.promise;h.agent.stop();release.resolve();const turn=await pending;
   assert.equal(turn.status,phase==='prepare'?'cancelled':'completed');
   const business=JSON.parse(await readFile(h.directory+'/'+h.agent.id+'.json','utf8'));
   const entries=(await readFile(h.agent.sdk.sessionFile,'utf8')).trim().split('\n').map(JSON.parse);
   assert.equal(entries.at(-1).data.status,business.turns.at(-1).status);assert.equal(entries.at(-1).data.answer,business.turns.at(-1).answer);
  }finally{await h.close();}
 });
});
