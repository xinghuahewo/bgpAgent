import { test, mock, after } from 'node:test';
import assert from 'node:assert/strict';
import * as files from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Check } from 'typebox/value';

// 固定模型结束消息，实际写入临时目录；只在选定的保存阶段注入等待或故障。
let active;
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
class FakeAgent {
  constructor(){this.state={messages:[]};}
  subscribe(){}
  async prompt(question){this.state.messages.push({role:'assistant',stopReason:'stop',content:[{type:'text',text:question+'：固定测试响应'}]});}
  abort(){}
  async waitForIdle(){}
}
const replacements=[
  mock.module('node:fs/promises',{namedExports:{...files,
    writeFile:async(path,body,options)=>{const h=active;h.writes++;await h.onWrite?.(h.writes);await files.writeFile(path,body,options);await h.onWritten?.(h.writes);},
    rename:async(from,to)=>{await active.onRename?.();await files.rename(from,to);},
    unlink:async path=>{await active.onUnlink?.();await files.unlink(path);}
  }}),
  mock.module('@earendil-works/pi-agent-core',{namedExports:{Agent:FakeAgent}}),
  mock.module('@earendil-works/pi-ai',{namedExports:{createModels:()=>({setProvider(){},getModel(){return {id:'fixture-model'};}})}}),
  mock.module('@earendil-works/pi-ai/providers/deepseek',{namedExports:{deepseekProvider:()=>({getModels:()=>[]})}}),
  mock.module(new URL('./tools.mjs',import.meta.url).href,{namedExports:{createTools:async()=>({tools:[],close:async()=>{}})}})
];
after(()=>{for(const item of replacements.reverse())item.restore();});
const {createDomeyeAgent}=await import('./agent.mjs?atomic-session-test');
const {createChatServer}=await import('./server.mjs');
async function fixture(t,options={}){
  const directory=await files.mkdtemp(join(tmpdir(),'domeye-atomic-history-'));
  const h={directory,events:[],writes:0,...options};active=h;
  h.agent=await createDomeyeAgent({modelConfig:{model:'fixture-model',apiKey:'synthetic-test-key'},historyDir:directory,
    onEvent:event=>{h.events.push(event);h.onEvent?.(event);}});
  h.target=join(directory,h.agent.id+'.json');h.disk=async()=>JSON.parse(await files.readFile(h.target,'utf8'));
  t.after(async()=>{await h.agent.close();await files.rm(directory,{recursive:true,force:true});});return h;
}

test('准备期间停止：拒绝重入，磁盘只交付 cancelled，随后仍可追问',async t=>{
  const entered=deferred(),release=deferred();
  const h=await fixture(t,{onWritten:async count=>{if(count===1){entered.resolve();await release.promise;}}});
  const pending=h.agent.ask('第一题');await entered.promise;
  try{
    assert.equal(h.agent.running,true);assert.equal(h.agent.turns[0].answer,'');
    await assert.rejects(h.agent.ask('不能重入'),/尚未结束/);await assert.rejects(files.readFile(h.target),{code:'ENOENT'});
    h.agent.stop();h.agent.stop();
  }finally{release.resolve();}
  const turn=await pending,disk=await h.disk();
  assert.equal(turn.status,'cancelled');assert.equal(turn.answer,'');assert.equal(h.agent.running,false);
  assert.equal(disk.turns[0].status,'cancelled');assert.equal(disk.turns[0].answer,'');assert.equal(disk.turns[0].cancelled,true);
  assert.equal(h.events.some(e=>e.type==='answer_final'),false);
  assert.equal((await h.agent.ask('后续问题')).status,'completed');
  assert.deepEqual((await h.disk()).turns.map(item=>item.status),['cancelled','completed']);
  assert.deepEqual(await files.readdir(h.directory),[h.agent.id+'.json']);
  assert.equal((await files.stat(h.directory)).mode & 0o777,0o700);assert.equal((await files.stat(h.target)).mode & 0o777,0o600);
});

test('取消快照准备失败：首次候选已写完也不能留下 completed 正式历史',async t=>{
  const entered=deferred(),release=deferred();
  const h=await fixture(t,{onWritten:async count=>{if(count===1){entered.resolve();await release.promise;}},
    onWrite:count=>{if(count===2)throw new Error('虚构取消快照准备失败');}});
  const pending=h.agent.ask('保存取消交错');await entered.promise;h.agent.stop();release.resolve();const turn=await pending;
  assert.equal(turn.status,'failed');assert.equal(turn.cancelled,true);assert.equal(turn.answer,'');assert.match(turn.error,/取消快照准备失败/);
  assert.equal(h.events.some(e=>e.type==='answer_final'),false);
  await assert.rejects(files.readFile(h.target),{code:'ENOENT'});assert.deepEqual(await files.readdir(h.directory),[]);
});

test('提交中、提交成功后的清理中及发布后停止，均不倒改已提交的完成结果',async t=>{
  for(const phase of ['commit','cleanup','published'])await t.test(phase,async t=>{
    const entered=deferred(),release=deferred();const hold=async()=>{entered.resolve();await release.promise;};
    const h=await fixture(t,phase==='cleanup'?{onUnlink:hold}:{onRename:hold});
    if(phase==='published')h.onEvent=event=>{if(event.type==='answer_final')h.agent.stop();};
    const pending=h.agent.ask('提交边界');await entered.promise;
    try{assert.equal(h.agent.turns[0].answer,'');assert.equal(h.events.some(e=>e.type==='answer_final'),false);if(phase!=='published')h.agent.stop();}
    finally{release.resolve();}
    const turn=await pending,disk=await h.disk();
    assert.equal(turn.status,'completed');assert.equal(disk.turns[0].status,'completed');assert.equal(turn.answer,disk.turns[0].answer);
    assert.equal(h.events.filter(e=>e.type==='answer_final').length,1);
    assert.equal(h.events.some(e=>e.type==='answer_end'&&e.stopReason==='aborted'),false);
    if(phase==='commit')assert.ok(turn.events.some(e=>e.type==='stop_during_history_commit'&&e.value.committed));
  });
});

test('准备或替换故障保留上一份历史，不发布失败答案；恢复后可保存后续问题',async t=>{
  for(const phase of ['written','rename'])await t.test(phase,async t=>{
    const h=await fixture(t);await h.agent.ask('此前已交付');const prior=await files.readFile(h.target,'utf8');
    const fault=()=>{throw new Error('虚构保存故障');};if(phase==='written')h.onWritten=fault;else h.onRename=()=>{h.agent.stop();fault();};
    const turn=await h.agent.ask('未交付问题');
    assert.equal(turn.status,'failed');assert.equal(turn.answer,'');assert.match(turn.error,/保存故障/);
    assert.equal(await files.readFile(h.target,'utf8'),prior);assert.equal(h.events.filter(e=>e.type==='answer_final').length,1);
    assert.deepEqual(await files.readdir(h.directory),[h.agent.id+'.json']);
    if(phase==='rename')assert.ok(turn.events.some(e=>e.type==='stop_during_history_commit'&&!e.value.committed));
    h.onWritten=undefined;h.onRename=undefined;assert.equal((await h.agent.ask('故障恢复后追问')).status,'completed');
    assert.deepEqual((await h.disk()).turns.map(item=>item.status),['completed','failed','completed']);assert.equal((await h.disk()).turns[1].answer,'');
  });
});

test('清理失败留在内存取证，不覆盖原始保存故障或冒充已落盘记录',async t=>{
  const h=await fixture(t,{onWritten:()=>{throw new Error('虚构准备故障');},onUnlink:()=>{throw new Error('虚构清理故障');}});
  const turn=await h.agent.ask('故障取证');assert.equal(turn.status,'failed');assert.match(turn.error,/准备故障/);
  assert.equal(turn.answer,'');assert.equal(h.events.some(e=>e.type==='answer_final'),false);
  assert.ok(turn.events.some(e=>e.type==='history_prepare_cleanup_failed'&&e.value.message==='虚构清理故障'));
  await assert.rejects(files.readFile(h.target),{code:'ENOENT'});
});

test('真实 HTTP 停止回执仅确认请求，done 与只读历史分别呈现取消或提交成功',async t=>{
  for(const phase of ['prepare','commit'])await t.test(phase,async t=>{
    const entered=deferred(),release=deferred();const hold=async()=>{entered.resolve();await release.promise;};
    const h=await fixture(t,phase==='prepare'?{onWritten:async count=>{if(count===1)await hold();}}:{onRename:hold});
    const service=await createChatServer({modelConfig:{provider:'deepseek',model:'deepseek-v4-pro',apiKey:'synthetic-test-key'},historyDir:h.directory,
      createAgent:async({onEvent})=>{h.onEvent=onEvent;return h.agent;}});
    const origin=await service.listen(0);
    const post=(path,value)=>fetch(origin+path,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(value)});
    try{
      const session=await post('/api/session',{}).then(r=>r.json());
      const response=await post('/api/chat',{sessionId:session.id,question:'停止语义'});await entered.promise;
      const receipt=await post('/api/stop',{sessionId:session.id}).then(r=>r.json());assert.deepEqual(receipt,{stopping:true});
      const contract=JSON.parse(await files.readFile(new URL('./openapi.json',import.meta.url),'utf8'));
      assert.equal(Check(contract.components.schemas.StopResponse,receipt),true);
      release.resolve();const events=(await response.text()).trim().split('\n').map(JSON.parse),done=events.find(e=>e.type==='done');
      assert.equal(done.turn.status,phase==='prepare'?'cancelled':'completed');assert.equal(done.turn.answer,phase==='prepare'?'':'停止语义：固定测试响应');
      const history=await fetch(origin+'/api/history/'+session.id).then(r=>r.json());
      assert.equal(history.turns[0].status,done.turn.status);assert.equal(history.turns[0].answer,done.turn.answer);
    }finally{release.resolve();await service.close();}
  });
});
