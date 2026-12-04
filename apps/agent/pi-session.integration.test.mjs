import {test,mock,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm,stat} from 'node:fs/promises';
import * as files from 'node:fs/promises';
import {queryProvider,modelRegistry,selectModel} from './models.mjs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import * as pi from '@earendil-works/pi-ai';

const originalFetch=globalThis.fetch;
// 测试全程只允许本机 fixture，意外模型、目录刷新或外网调用立即失败。
globalThis.fetch=(url,options)=>{assert.equal(new URL(String(url)).hostname,'127.0.0.1','离线测试禁止外网');return originalFetch(url,options);};
after(()=>{globalThis.fetch=originalFetch;});
const KEY='synthetic-sdk-key';
const catalog=pi.createModels();catalog.setProvider(queryProvider('deepseek'));catalog.setProvider(queryProvider('zai'));
catalog.setProvider(queryProvider('llamacpp'));
let failNextRename=false;
const model=catalog.getModel('deepseek','deepseek-flash');
const fixture={state:'not_available',count:null,raw_count:0,unit:'/24 块',version:'fixture-v1',collector:'rrc25',coverage:'partial_window'};
let active;
const call=(name,args,id=name)=>({content:[{type:'toolCall',id,name,arguments:args}],stopReason:'toolUse'});
const answer=text=>({content:[{type:'text',text}],stopReason:'stop'});
function stream(selected,context,options){
  const h=active,index=h.requests.length;
  h.requests.push({model:selected.id,provider:selected.provider,apiKey:options.apiKey,context:structuredClone(context),maxTokens:options.maxTokens,reasoning:options.reasoning,maxRetries:options.maxRetries});
  const result=pi.createAssistantMessageEventStream();
  queueMicrotask(async()=>{
    try{
      let step=h.steps[index];assert.ok(step,'出现脚本外模型调用');
      if(typeof step==='function')step=step(context,options);
      step.started?.();
      if(step.wait)await new Promise(done=>options.signal.addEventListener('abort',done,{once:true}));
      const message={role:'assistant',api:selected.api,provider:selected.provider,model:selected.id,timestamp:Date.now(),
        usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
        ...step,stopReason:options.signal.aborted?'aborted':step.stopReason};
      delete message.wait;delete message.started;
      result.push({type:'start',partial:message});
      for(const [contentIndex,part] of message.content.entries())if(part.type==='text')result.push({type:'text_delta',contentIndex,delta:part.text,partial:message});
      if(['aborted','error'].includes(message.stopReason))result.push({type:'error',reason:message.stopReason,error:message});
      else result.push({type:'done',reason:message.stopReason,message});
    }catch(error){h.errors.push(error);result.push({type:'error',reason:'error',error:{role:'assistant',content:[],stopReason:'error',errorMessage:error.message,usage:{cost:{total:0}},timestamp:Date.now()}});}
  });
  return result;
}
// 仅在临时会话中加载旧回答规则，复现规则升级前后的真实 SDK 绑定检查。
const mocks=[mock.module('node:fs/promises',{namedExports:{...files,
  readFile:async(path,...args)=>{
    if(active?.instructions!==undefined && String(path)===new URL('./agent-instructions.md',import.meta.url).href)return active.instructions;
    if(active?.apiDescription!==undefined && String(path)===new URL('./data/openapi-unified.json',import.meta.url).href){
      const spec=JSON.parse(await files.readFile(path,'utf8'));
      spec.info.description=active.apiDescription;
      return JSON.stringify(spec);
    }
    return files.readFile(path,...args);
  },
  rename:async(...args)=>{if(failNextRename){failNextRename=false;throw new Error('synthetic rename failure');}return files.rename(...args);}}}),mock.module('@earendil-works/pi-ai',{namedExports:{...pi,createModels:()=>({setProvider(){},getModel:(provider,id)=>catalog.getModel(provider,id),streamSimple:stream})}}),
  mock.module(new URL('./docs.mjs',import.meta.url).href,{namedExports:{createDocs:async()=>async()=>active?.docsResult??({results:[{title:'人工定义',source:'fixture:definitions:L1',text:'Unknown 保持未知，单位为 /24 块。'}]})}})];
after(()=>mocks.reverse().forEach(item=>item.restore()));
const {createDomeyeAgent}=await import('./agent.mjs');
const {REPORT_INSTRUCTIONS,REPORT_INSTRUCTIONS_BEFORE_STYLE,PRE_RUN_LIMIT_REPORT_INSTRUCTIONS}=await import('./reporting/chat-tool.mjs');
// 答复写法调整前的精确旧回答规则；旧会话按它还原，不读取当前规则代替。
const styleBefore=await files.readFile(new URL('./data/agent-instructions-2026-10-12.md',import.meta.url),'utf8');
const asListBefore=styleBefore.split('\n# AS 列表\n')[0];
const fixedBefore=await files.readFile(new URL('./data/agent-instructions-2026-10-14.md',import.meta.url),'utf8');
const executeBefore=await files.readFile(new URL('./data/execute-description-2026-10-14.md',import.meta.url),'utf8');
const contractBefore=await files.readFile(new URL('./data/openapi-unified-20261009.json',import.meta.url),'utf8');
const sourceBefore=JSON.parse(await files.readFile(new URL('./data/unified-source-20261009.json',import.meta.url),'utf8'));
async function legacyContractBinding(file, mutate=()=>{}) {
  const entries=(await readFile(file,'utf8')).trim().split('\n').map(JSON.parse);
  const binding=entries.findLast(entry=>entry.customType==='domeye_binding');
  binding.data.identity.apiSpecHash=createHash('sha256').update(contractBefore).digest('hex');
  binding.data.identity.apiSourceSnapshot=structuredClone(sourceBefore);
  mutate(binding.data.identity);
  binding.data.sha256=createHash('sha256').update(JSON.stringify(binding.data.identity)).digest('hex');
  await writeFile(file,entries.map(entry=>JSON.stringify(entry)).join('\n')+'\n');
}
test('实际模型请求逐字使用当前答复写法，旧指令快照保留',async t=>{
  const section=text=>text.split('# 答复写法\n')[1]?.split('\n# 回答依据\n')[0];
  const expected=section(await readFile(new URL('./agent-instructions.md',import.meta.url),'utf8'));assert.ok(expected?.includes('首句直接回答'));assert.notEqual(expected,section(fixedBefore));
  const h=await setup(t,[answer('直接回答所问。')]);
  const turn=await h.agent.ask('简要回答本题');assert.equal(turn.status,'completed',turn.error);
  const prompt=pi.getCurrentSystemPrompt(h.requests[0].context.messages);
  assert.equal(section(prompt),expected);
  assert.match(prompt,/数据会持续更新/);assert.doesNotMatch(prompt,/recoveryStopped|refresh_exhausted|retry_exhausted/);
  assert.deepEqual(h.errors,[]);
});
async function legacyExecuteBinding(file) {
  const entries=(await readFile(file,'utf8')).trim().split('\n').map(JSON.parse);
  const binding=entries.findLast(entry=>entry.customType==='domeye_binding');
  binding.data.identity.tools.find(tool=>tool.name==='execute').description=executeBefore;
  binding.data.sha256=createHash('sha256').update(JSON.stringify(binding.data.identity)).digest('hex');
  await writeFile(file,entries.map(entry=>JSON.stringify(entry)).join('\n')+'\n');
}

// 在临时转录中把报告说明还原为旧版并重算绑定摘要，不改正式历史。
async function legacyReportBinding(file){
  const entries=(await readFile(file,'utf8')).trim().split('\n').map(JSON.parse);
  const binding=entries.findLast(entry=>entry.customType==='domeye_binding');
  assert.ok(binding.data.identity.systemPrompt.endsWith(REPORT_INSTRUCTIONS));
  binding.data.identity.systemPrompt=binding.data.identity.systemPrompt.replace(REPORT_INSTRUCTIONS,REPORT_INSTRUCTIONS_BEFORE_STYLE);
  binding.data.sha256=createHash('sha256').update(JSON.stringify(binding.data.identity)).digest('hex');
  await writeFile(file,entries.map(entry=>JSON.stringify(entry)).join('\n')+'\n');
}
const {createChatServer}=await import('./server.mjs');
const {createAttachmentStore}=await import('./attachments.mjs');
const server=createServer((req,res)=>{if(active?.holdHttp){active.holdHttp(res);return;}res.writeHead(200,{'content-type':'application/json','x-domeye-result-version':'fixture-v1'});res.end(JSON.stringify(fixture));}).listen(0,'127.0.0.1');
await once(server,'listening');after(()=>server.close());
const apiBaseUrl=`http://127.0.0.1:${server.address().port}`;
const read=call('execute',{code:'async () => await domeye.request({method:"GET",path:"/api/v1/healthz"})'});

// 用真实 SDK 整理多轮转录，仅模型返回由脚本固定；不把模型摘要质量当成已验证事实。
function longHistory() {
  const steps=Array.from({length:12},(_,i)=>answer(`第 ${i} 轮原始回答：`+'observation '.repeat(500)));
  steps.at(-1).usage={input:150000,output:2000,cacheRead:0,cacheWrite:0,totalTokens:152000,cost:{total:0}};
  return steps;
}
test('短会话读取中文文档后可继续，不把工具留档副本计成待整理上下文',async t=>{
  // 用真实工具保存正文和 details，复现只读过一份文档就反复触发空整理的情况。
  const h=await setup(t,[call('docs',{query:'观测边界'}),{...answer('已核对业务说明。'),
    usage:{input:21750,output:1256,cacheRead:0,cacheWrite:0,totalTokens:23006,cost:{total:0}}},answer('可以继续。')],{longContext:true});
  h.docsResult={results:[{title:'人工中文说明',source:'fixture:definitions:L1',text:'观测'.repeat(13500)}]};
  assert.equal((await h.agent.ask('读取业务说明')).status,'completed');
  const turn=await h.agent.ask('给我讲讲也门相关情况');
  assert.equal(turn.status,'completed',turn.error);assert.equal(turn.contextError,undefined);
  assert.equal(h.agent.context.compactions,0);assert.equal(h.requests.length,3);
  assert.ok(!h.events.some(event=>event.type==='context'));assert.deepEqual(h.errors,[]);
});

test('接口目录流式输出后正常保存，重开仍保留接口名且不触发引用改写',async t=>{
  const text='可调用 queryResourceStatistics 读取 global 独立 RIB 统计点。';
  const h=await setup(t,[answer(text),answer(text)]);
  const turn=await h.agent.ask('有哪些api可以调用');
  assert.ok(h.events.some(event=>event.type==='answer_delta'&&event.text===text));
  assert.equal(turn.status,'completed',turn.error);
  assert.equal(turn.answer,text);
  assert.equal(h.requests.length,1,'接口名不能触发第二次改写请求');
  assert.equal(turn.events.some(event=>event.type==='answer_citation_check'),false);
  assert.deepEqual(h.events.filter(event=>event.type==='answer_final'),[{type:'answer_final',text}]);
  const saved=JSON.parse(await readFile(join(h.historyDir,h.agent.id+'.json'),'utf8'));
  assert.equal(saved.turns[0].answer,text);assert.equal(saved.turns[0].status,'completed');
  const file=h.agent.sdk.sessionFile;
  await h.agent.close();
  const resumed=await setup(t,[],{historyDir:h.historyDir,resumeFile:file});
  assert.equal(resumed.agent.turns[0].answer,text);
  assert.equal(resumed.agent.turns[0].status,'completed');
  assert.equal(resumed.requests.length,0);assert.deepEqual(h.errors,[]);
});

test('真实SDK保留引用改写草稿，业务历史只确认最终答复，重开仍可继续',async t=>{
  let sourceId, wrongId;
  const h=await setup(t,[call('docs',{query:'观测边界'}),context=>{
    sourceId=/\[来源:(S[0-9a-f]{16})\]/.exec(JSON.stringify(context))?.[1];
    assert.ok(sourceId);
    wrongId=sourceId.slice(0,-1)+(sourceId.endsWith('0')?'1':'0');
    return answer(`保持未知。[citation:${wrongId}]`);
  },context=>{
    const feedback=context.messages.findLast(message=>message.role==='user')?.content;
    assert.equal(typeof feedback,'string');
    assert.match(feedback,/冒号前必须是中文“来源”/);
    assert.ok(feedback.includes(`[来源:${sourceId}]`),'改写请求提供可直接复制的完整引用');
    return answer(`保持未知。[citation:${sourceId}]`);
  }]);
  const turn=await h.agent.ask('说明观测边界');
  assert.equal(turn.status,'completed',turn.error);
  assert.equal(turn.answer,`保持未知。[来源:${sourceId}]`);
  assert.equal(h.requests.length,3);
  assert.equal(h.events.filter(e=>e.type==='answer_final').length,1);
  const file=h.agent.sdk.sessionFile;
  const business=JSON.parse(await readFile(join(h.historyDir,h.agent.id+'.json'),'utf8'));
  assert.equal(business.turns[0].answer,turn.answer);
  const raw=await readFile(file,'utf8');
  assert.ok(raw.includes(`[citation:${wrongId}]`));
  assert.ok(raw.includes(`[citation:${sourceId}]`));
  assert.deepEqual(turn.events.filter(e=>e.type==='answer_citation_format').map(e=>e.value.sourceIds),[[sourceId]]);
  await h.agent.close();
  const resumed=await setup(t,[answer('继续原会话。')],{historyDir:h.historyDir,resumeFile:file});
  assert.equal(resumed.agent.turns[0].answer,turn.answer);
  assert.equal((await resumed.agent.ask('继续')).status,'completed');
  assert.deepEqual(h.errors,[]);assert.deepEqual(resumed.errors,[]);
});
test('旧会话保留空整理失败记录，重开后可以继续原问题',async t=>{
  const h=await setup(t,[call('docs',{query:'观测边界'}),answer('业务说明已读取。')],{longContext:true});
  h.docsResult={results:[{title:'人工中文说明',source:'fixture:definitions:L1',text:'观测'.repeat(13500)}]};
  await h.agent.ask('读取业务说明');
  const sessionId=h.agent.id,file=h.agent.sdk.sessionFile,businessFile=join(h.historyDir,sessionId+'.json');await h.agent.close();
  // 在临时记录中重建旧版已确认的失败轮次；修复不能删除它或要求用户换一段会话。
  const saved=JSON.parse(await readFile(businessFile,'utf8')),raw=await readFile(file,'utf8'),entries=raw.trim().split('\n').map(JSON.parse);
  const failed={id:randomUUID(),question:'给我讲讲也门相关情况',answer:'',status:'failed',contextError:true,
    error:'上下文整理未完成，原始记录已保留，可再次发送问题。Nothing to compact (session too small)',events:[]};
  saved.turns.push(failed);
  await writeFile(businessFile,JSON.stringify(saved));
  await writeFile(file,raw+JSON.stringify({type:'custom',id:randomUUID(),parentId:entries.at(-1).id,
    timestamp:new Date().toISOString(),customType:'domeye_turn',data:failed})+'\n');
  const priorTranscript=await readFile(file,'utf8');
  const restored=await setup(t,[answer('现在可以继续原问题。')],{historyDir:h.historyDir,resumeFile:file,longContext:true});
  assert.equal(restored.agent.id,sessionId);assert.deepEqual(restored.agent.turns.at(-1),failed);
  const turn=await restored.agent.ask(failed.question);assert.equal(turn.status,'completed',turn.error);
  assert.equal(restored.requests.length,1);assert.equal(restored.agent.context.compactions,0);
  assert.deepEqual(restored.agent.turns[0].sources,saved.turns[0].sources);
  assert.ok(JSON.stringify(restored.requests[0].context).includes('观测'.repeat(13500)));
  assert.ok((await readFile(file,'utf8')).startsWith(priorTranscript));assert.deepEqual(restored.errors,[]);
});
test('中文正文确实过长时仍整理，不因移除留档字段而漏掉容量检查',async t=>{
  // 模型用量故意维持低值，验证正文估算仍独立生效，摘要与原文均保持可续接。
  const summarize=(_context,options)=>answer(options.maxTokens<32768?'交接摘要：观测仍为 Unknown。':'整理后继续。');
  const h=await setup(t,[answer('观测'.repeat(20000)),answer('边界'.repeat(20000)),summarize,summarize,summarize],{longContext:true});
  for(const question of ['第一轮','第二轮'])assert.equal((await h.agent.ask(question)).status,'completed');
  const turn=await h.agent.ask('继续');assert.equal(turn.status,'completed',turn.error);assert.equal(turn.answer,'整理后继续。');
  assert.equal(turn.contextCompacted,true);assert.equal(h.agent.context.compactions,1);assert.deepEqual(h.errors,[]);
  assert.match(JSON.stringify(h.requests.at(-1).context),/交接摘要/);
});
test('首轮大附件不整理空历史，引用内容可直接进入模型',async t=>{
  const h=await setup(t,[answer('首轮附件已读取。')],{longContext:true});
  const store=await createAttachmentStore(h.historyDir);
  const uploaded=await store.upload(h.agent.id,{name:'密集记录.txt',base64:Buffer.from('datum=1\n'.repeat(10000)).toString('base64')});
  const turn=await h.agent.ask('读取附件',{attachments:await store.select(h.agent.id,[uploaded.id])});
  assert.equal(turn.status,'completed',turn.error);assert.equal(h.requests.length,1);assert.equal(h.agent.context.compactions,0);
  assert.ok(JSON.stringify(h.requests[0].context).length>100000);assert.ok(!h.events.some(event=>event.type==='context'));
});
test('引用展开后过大的输入不请求模型，失败后仍能继续',async t=>{
  const h=await setup(t,[answer('缩短输入后可继续。')],{longContext:true});
  const store=await createAttachmentStore(h.historyDir);
  const tooLarge=await store.upload(h.agent.id,{name:'多行记录.txt',base64:Buffer.from('x'+'\n'.repeat(95999)).toString('base64')});
  const failed=await h.agent.ask('读取多行附件',{attachments:await store.select(h.agent.id,[tooLarge.id])});
  assert.equal(failed.status,'failed');assert.match(failed.error,/问题与附件超出上下文容量/);assert.equal(h.requests.length,0);assert.equal(h.agent.running,false);
  const continued=await h.agent.ask('继续简短问答');assert.equal(continued.status,'completed',continued.error);assert.equal(h.requests.length,1);assert.deepEqual(h.errors,[]);
});
test('长会话整理后继续回答，完整记录及摘要均可重开，公开流不泄露摘要',async t=>{
  const h=await setup(t,[...longHistory(),answer('交接摘要：用户只研究 RRC25；fixture-v1 的数量为 Unknown。'),answer('当前轮次摘要：保持 /24 块单位。'),answer('继续核对，仍为未知。')],{longContext:true});
  for(let i=0;i<12;i++)assert.equal((await h.agent.ask('原始问题 '+i)).status,'completed');
  const turn=await h.agent.ask('继续刚才的问题');assert.equal(turn.status,'completed',turn.error);
  assert.equal(turn.contextCompacted,true);assert.equal(h.agent.context.compactions,1);assert.deepEqual(h.errors,[]);
  assert.equal(h.requests.length,15);
  assert.equal(h.requests[12].maxTokens,13107,'历史摘要使用 Pi 按 16384 预留值计算的额度');
  assert.equal(h.requests[13].maxTokens,8192,'长轮次摘要使用 Pi 的独立额度');
  assert.ok(h.requests.slice(12,14).every(request=>request.reasoning==='high'));
  assert.ok(h.requests.slice(12,14).every(request=>request.model==='deepseek-flash'));
  assert.ok(h.requests.slice(0,12).every(request=>request.reasoning==='high'&&request.maxTokens===32768));
  assert.equal(h.requests[14].reasoning,'high');assert.equal(h.requests[14].maxTokens,32768);
  assert.ok(JSON.stringify(h.requests[14].context).includes('交接摘要'),JSON.stringify(h.requests[14].context.messages.map(m=>({role:m.role,content:JSON.stringify(m.content).slice(0,140),summary:m.summary}))));
  assert.match(JSON.stringify(h.requests[14].context),/第 11 轮原始回答/);
  assert.equal(turn.timings.models[0].phase,'context');assert.equal(turn.timings.models[1].phase,'context');assert.equal(turn.timings.models[2].phase,'answer');
  assert.ok(turn.events.some(e=>e.type==='context_model' && e.value.usage));
  assert.ok(!h.events.some(e=>e.type==='answer_delta' && e.text.includes('交接摘要')));
  assert.deepEqual(h.events.filter(e=>e.type==='context').map(e=>e.state),['organizing','ready']);
  const file=h.agent.sdk.sessionFile,id=h.agent.id;
  const transcript=await readFile(file,'utf8');assert.match(transcript,/第 0 轮原始回答/);assert.match(transcript,/"type":"compaction"/);
  assert.equal(JSON.parse(await readFile(join(h.historyDir,id+'.json'),'utf8')).turns.length,13);
  await h.agent.close();
  const restored=await setup(t,[answer('重开后接着聊。')],{historyDir:h.historyDir,resumeFile:file,longContext:true});
  assert.equal(restored.agent.id,id);assert.equal(restored.agent.turns.length,13);
  assert.equal((await restored.agent.ask('继续')).status,'completed');
  assert.equal(restored.requests[0].reasoning,'high');assert.equal(restored.requests[0].maxTokens,32768);
  assert.match(JSON.stringify(restored.requests[0].context),/交接摘要.*RRC25/);
});

test('整理失败不重试、不删除原文；用户可重发并完成整理',async t=>{
  const h=await setup(t,[...longHistory(),{...answer('未完成摘要'),stopReason:'error',errorMessage:'503 synthetic'},answer('保留 Unknown 与 fixture-v1。'),answer('当前轮次摘要。'),answer('继续回答。')],{longContext:true});
  for(let i=0;i<12;i++)await h.agent.ask('问题 '+i);
  const failed=await h.agent.ask('等待整理');assert.equal(failed.status,'failed');assert.equal(failed.contextError,true);
  assert.equal(h.requests.length,13);assert.equal(h.agent.context.compactions,0);assert.equal(h.agent.turns[0].status,'completed');
  const retried=await h.agent.ask('再次发送');assert.equal(retried.status,'completed',retried.error);
  assert.equal(h.requests.length,16);assert.equal(h.agent.context.compactions,1);
});

test('整理过程中停止会取消摘要请求，原始会话仍能恢复',async t=>{
  let started;const ready=new Promise(done=>started=done);
  const h=await setup(t,[...longHistory(),{...answer('未完成摘要'),wait:true,started}],{longContext:true});
  for(let i=0;i<12;i++)await h.agent.ask('问题 '+i);
  const pending=h.agent.ask('整理时停止');await ready;h.agent.stop();const turn=await pending;
  assert.equal(turn.status,'cancelled');assert.equal(turn.answer,'');assert.equal(h.requests.length,13);
  assert.equal(h.agent.context.compactions,0);const file=h.agent.sdk.sessionFile;await h.agent.close();
  const restored=await setup(t,[],{historyDir:h.historyDir,resumeFile:file,longContext:true});
  assert.equal(restored.agent.turns.at(-1).status,'cancelled');assert.equal(restored.agent.turns.length,13);
});

test('多次整理承接此前摘要；恢复后的新一轮仍保留近期原文',async t=>{
  const summarize=(context,options)=>answer(options.maxTokens<32768?'持续摘要：用户限定 RRC25，数量 Unknown，单位 /24 块。':'整理后的正常回答。');
  const h=await setup(t,[...longHistory(),summarize,summarize,summarize,...longHistory(),summarize,summarize,summarize],{longContext:true});
  for(let batch=0;batch<2;batch++){
    for(let i=0;i<12;i++)assert.equal((await h.agent.ask(`第 ${batch} 批问题 ${i}`)).status,'completed');
    const turn=await h.agent.ask('继续当前话题');assert.equal(turn.status,'completed',turn.error);assert.equal(turn.answer,'整理后的正常回答。');
  }
  assert.equal(h.agent.context.compactions,2);assert.equal(h.agent.turns.length,26);assert.deepEqual(h.errors,[]);
  assert.ok(JSON.stringify(h.requests[27].context).includes('持续摘要：用户限定 RRC25'));
  assert.ok(JSON.stringify(h.requests.at(-1).context).includes('第 1 批问题 11'));
});

test('任一段摘要为空、截断或调用工具时不覆盖旧上下文，恢复后可再次整理',async t=>{
  for(const invalid of [answer(''),{...answer('未完成摘要'),stopReason:'length'},call('execute',{code:'async () => 1'})])for(const afterHistory of [false,true]){
    const pending=afterHistory?[answer('尚未提交的历史摘要')]:[];
    const h=await setup(t,[...longHistory(),...pending,invalid],{longContext:true});
    for(let i=0;i<12;i++)await h.agent.ask('问题 '+i);
    assert.equal((await h.agent.ask('继续')).status,'failed');assert.equal(h.agent.context.compactions,0);
    assert.equal(h.requests.length,13+pending.length);assert.equal(h.agent.turns[0].status,'completed');
    assert.ok(h.requests.every(request=>request.maxRetries===0));
    const file=h.agent.sdk.sessionFile,raw=await readFile(file,'utf8');
    assert.ok(!raw.includes('"type":"compaction"'));assert.ok(!raw.includes('尚未提交的历史摘要'));
    assert.equal(trace(h.agent.turns.at(-1)).length,0);
    await h.agent.close();
    const restored=await setup(t,[answer('已保留来源和 Unknown。'),answer('本轮交接完成。'),answer('恢复后继续回答。')],
      {historyDir:h.historyDir,resumeFile:file,longContext:true});
    assert.equal(restored.agent.turns.at(-1).status,'failed');
    const turn=await restored.agent.ask('重新整理后继续');assert.equal(turn.status,'completed',turn.error);
    assert.equal(restored.requests.length,3);assert.equal(restored.agent.context.compactions,1);
    assert.ok((await readFile(file,'utf8')).startsWith(raw));assert.deepEqual(restored.errors,[]);
    await restored.agent.close();
  }
});

test('切换聊天提供方后摘要仍固定 Flash high，问答模型不变',async t=>{
  for(const [provider,id] of [['zai','glm-5.3-flashx'],['llamacpp','qwen3.8-27b']]){
    const h=await setup(t,[...longHistory(),answer('历史交接完成。'),answer('当前轮次交接完成。'),answer('继续回答。')],{longContext:true});
    await h.agent.setModel({provider,model:id,apiKey:KEY,thinkingLevel:'high',...(provider==='llamacpp'?{baseUrl:'http://127.0.0.1:8081/v1'}:{})});
    for(let i=0;i<12;i++)assert.equal((await h.agent.ask('原问题 '+i)).status,'completed');
    const turn=await h.agent.ask('继续');assert.equal(turn.status,'completed',turn.error);
    assert.equal(h.requests[12].maxTokens,13107);assert.equal(h.requests[13].maxTokens,8192);
    assert.ok(h.requests.slice(12,14).every(request=>request.provider==='deepseek'&&request.model==='deepseek-flash'));
    assert.equal(h.requests[14].provider,provider);assert.equal(h.requests[14].model,id);
    assert.ok(h.requests.every(request=>request.reasoning==='high'));assert.deepEqual(h.errors,[]);
    await h.agent.close();
  }
});
const trace=turn=>turn.events.filter(e=>e.type==='tool_execution_start').map(e=>e.value.toolName);
async function setup(t,steps,{sdk=true,historyDir,resumeFile,datasetId,longContext=false,reportService,instructions,skillCommands=false,apiDescription}={}){
  historyDir??=await mkdtemp(join(tmpdir(),'domeye-pi-sdk-'));
  t.after(()=>rm(historyDir,{recursive:true,force:true}));
  const h=active={steps,requests:[],errors:[],events:[],historyDir,instructions,apiDescription};
  h.agent=await createDomeyeAgent({modelConfig:{provider:'deepseek',model:model.id,apiKey:KEY,thinkingLevel:'high'},
    apiBaseUrl,historyDir,datasetId,reportService,...(sdk?{sdk:{resumeFile,longContext,skillCommands}}:{}),onEvent:e=>h.events.push(e)});
  t.after(()=>h.agent.close());return h;
}

test('业务 API 说明更新后原会话可继续，保留历史引用并可再次恢复',async t=>{
  for(const report of [false,true])await t.test(report?'带报告工具':'普通问答',async t=>{
    const options=report?{reportService:{}}:{};
    const original=await setup(t,[read,answer('已保存 fixture-v1，数量仍为 Unknown。')],options);
    assert.equal((await original.agent.ask('保存本次观察范围')).status,'completed');
    const file=original.agent.sdk.sessionFile,id=original.agent.id,businessFile=join(original.historyDir,id+'.json');
    await original.agent.close();
    const transcript=await readFile(file,'utf8'),business=JSON.parse(await readFile(businessFile,'utf8'));
    const updated={...options,historyDir:original.historyDir,resumeFile:file,apiDescription:'业务接口补充说明；Agent 工具和消息格式未变。'};
    const resumed=await setup(t,[context=>{
      assert.match(JSON.stringify(context),/fixture-v1/);
      assert.match(JSON.stringify(context),/保存本次观察范围/);
      return answer('继续沿用已保存的观察范围。');
    }],updated);
    assert.equal(resumed.agent.id,id);assert.deepEqual(resumed.agent.turns,business.turns);
    assert.equal(resumed.requests.length,0,'恢复本身无需模型调用');
    assert.equal((await resumed.agent.ask('接着刚才继续')).status,'completed');
    assert.deepEqual(resumed.agent.turns[0],business.turns[0]);
    assert.ok((await readFile(file,'utf8')).startsWith(transcript),'旧转录含来源信息原样保留');
    assert.notEqual(JSON.parse(await readFile(businessFile,'utf8')).api_spec_sha256,business.api_spec_sha256);
    assert.deepEqual(resumed.errors,[]);await resumed.agent.close();
    const reopened=await setup(t,[answer('再次恢复后继续。')],updated);
    assert.equal(reopened.agent.id,id);assert.equal(reopened.agent.turns.length,2);
    assert.equal((await reopened.agent.ask('再次继续')).status,'completed');
    assert.deepEqual(reopened.agent.turns[0],business.turns[0]);assert.deepEqual(reopened.errors,[]);
  });
});

test('真实 Pi 工具创建报告并保存引用，恢复后读报告依据、另建修订，不串其他会话',async t=>{
  const id=randomUUID(),revisedId=randomUUID(),created=[],revisions=[];
  const job={id,title:'合成报告',state:'running',task:{mode:'full'},summary:'正在生成',markdownUrl:null};
  const reports={status:async()=>({configured:true}),catalog:async()=>({modes:['full']}),get:async reportId=>{assert.equal(reportId,id);return {...job};},
    create:async(task,options)=>{created.push({task,options});return {...job};},
    readDocument:async()=>({path:'analysis_record.md',text:'合成证据：数量 Unknown，不能补零。',sha256:'f'.repeat(64),offset:0,totalCharacters:23,nextOffset:null}),
    revise:async(reportId,value,options)=>{revisions.push({reportId,value,options});return {...job,id:revisedId,parentReportId:id,state:'queued'};}};
  const h=await setup(t,[call('report',{action:'create',instructions:'按当前讨论生成图文报告'}),answer('报告已开始，仍在生成中。')],{reportService:reports});
  const first=await h.agent.ask('/report 当前话题',{reportRequest:{action:'create'}});assert.equal(first.status,'completed',first.error);assert.equal(first.reports[0].id,id);
  assert.equal(created[0].options.conversation.sessionId,h.agent.id);assert.equal(created[0].options.conversation.turnId,first.id);
  const sessionId=h.agent.id,resumeFile=h.agent.sdk.sessionFile;await h.agent.close();job.state='awaiting_review';job.markdownUrl='/report.md';
  const resumed=await setup(t,[call('report',{action:'read',reportId:id,path:'analysis_record.md'}),context=>{
    const result=JSON.parse(context.messages.at(-1).content[0].text);return answer('证据保留 Unknown。'+result.document.citation);
  },call('report',{action:'revise',reportId:id,instructions:'修改图注，保留原稿'}),answer('已创建修订，原稿保留。'),
  call('report',{action:'read',reportId:randomUUID()}),answer('这份报告不属于当前会话。')],{historyDir:h.historyDir,resumeFile,reportService:reports});
  assert.equal(resumed.agent.id,sessionId);const readTurn=await resumed.agent.ask('刚才报告的依据是什么？');
  assert.equal(readTurn.status,'completed',readTurn.error);assert.equal(readTurn.sources[0].kind,'report');assert.match(readTurn.sources[0].text,/Unknown/);
  assert.match(JSON.stringify(resumed.requests[0].context),/awaiting_review/);
  const revised=await resumed.agent.ask('修改图注',{reportRequest:{action:'revise',reportId:id}});assert.equal(revised.reports[0].id,revisedId);assert.equal(revisions[0].options.conversation.turnId,revised.id);
  const denied=await resumed.agent.ask('读另一个报告');assert.equal(denied.reports,undefined);assert.match(JSON.stringify(resumed.requests.at(-1).context),/不能读取其他会话/);
  assert.deepEqual(resumed.errors,[]);
});

test('增加报告工具后旧 SDK 会话保留完整历史且可再次恢复，其他绑定差异仍拒绝',async t=>{
  const original=await setup(t,[answer('已有的完整问答')]);await original.agent.ask('已有问题');
  const id=original.agent.id,file=original.agent.sdk.sessionFile;await original.agent.close();
  const reports={get:async()=>{throw new Error('不应读取报告');}};
  const upgraded=await setup(t,[answer('继续原来的话题')],{historyDir:original.historyDir,resumeFile:file,reportService:reports});
  assert.equal(upgraded.agent.id,id);assert.equal(upgraded.agent.turns[0].answer,'已有的完整问答');
  assert.equal((await upgraded.agent.ask('接着聊')).status,'completed');await upgraded.agent.close();
  const resumed=await setup(t,[],{historyDir:original.historyDir,resumeFile:file,reportService:reports});assert.equal(resumed.agent.turns.length,2);
});

test('取消报告预算后精确旧绑定可续聊，原转录保留，额外绑定变化仍拒绝',async t=>{
  const reports={get:async()=>{throw new Error('不应读取报告');}};
  const original=await setup(t,[call('docs',{query:'观测边界'}),answer('原 AS42337 问答与引用保留。')],{reportService:reports,instructions:styleBefore});
  await original.agent.ask('调研这个 AS');
  const id=original.agent.id,file=original.agent.sdk.sessionFile,businessFile=join(original.historyDir,id+'.json');
  await original.agent.close();
  // 在临时历史中还原真实旧版本的提示词和 JSON Schema，不改正式历史。
  const entries=(await readFile(file,'utf8')).trim().split('\n').map(JSON.parse);
  const binding=entries.findLast(entry=>entry.customType==='domeye_binding');
  binding.data.identity.systemPrompt=binding.data.identity.systemPrompt.replace(REPORT_INSTRUCTIONS,PRE_RUN_LIMIT_REPORT_INSTRUCTIONS);
  assert.match(binding.data.identity.systemPrompt,/窗口和费用上限；[\s\S]*专用作者与预算，/);
  const tool=binding.data.identity.tools.find(tool=>tool.name==='report');
  const {path,offset,...fields}=tool.parameters.properties;
  tool.parameters.properties={...fields,maxCostCny:{type:'number',minimum:0.1,maximum:3},path,offset};
  binding.data.sha256=createHash('sha256').update(JSON.stringify(binding.data.identity)).digest('hex');
  const legacy=entries.map(entry=>JSON.stringify(entry)).join('\n')+'\n';await writeFile(file,legacy);
  const business=await readFile(businessFile,'utf8'),turns=JSON.parse(business).turns;
  const upgraded=await setup(t,[answer('按新的运行限制继续。')],{historyDir:original.historyDir,resumeFile:file,reportService:reports});
  assert.equal(upgraded.agent.id,id);assert.deepEqual(upgraded.agent.turns,turns);
  assert.equal(await readFile(businessFile,'utf8'),business);assert.ok((await readFile(file,'utf8')).startsWith(legacy));
  assert.equal((await upgraded.agent.ask('继续')).status,'completed');
  assert.match(pi.getCurrentSystemPrompt(upgraded.requests[0].context.messages),/单独配置的写作模型/);
  const currentBinding=(await readFile(file,'utf8')).trim().split('\n').map(JSON.parse).findLast(entry=>entry.customType==='domeye_binding');
  assert.ok(!Object.hasOwn(currentBinding.data.identity.tools.find(tool=>tool.name==='report').parameters.properties,'maxCostCny'));
  await upgraded.agent.close();
  const resumed=await setup(t,[],{historyDir:original.historyDir,resumeFile:file,reportService:reports});
  assert.equal(resumed.agent.turns.length,2);assert.deepEqual(resumed.agent.turns[0],turns[0]);await resumed.agent.close();
  // 即使是旧报告版本，也不能借迁移放过其他提示词变化。
  await writeFile(businessFile,business);binding.data.identity.systemPrompt+='\n未批准的另一条规则';
  binding.data.sha256=createHash('sha256').update(JSON.stringify(binding.data.identity)).digest('hex');
  const invalid=entries.map(entry=>JSON.stringify(entry)).join('\n')+'\n';await writeFile(file,invalid);
  await assert.rejects(()=>createDomeyeAgent({modelConfig:{provider:'deepseek',model:model.id,apiKey:KEY,thinkingLevel:'high'},apiBaseUrl,
    historyDir:original.historyDir,reportService:reports,sdk:{resumeFile:file}}),/绑定不同/);
  assert.equal(await readFile(file,'utf8'),invalid);assert.equal(await readFile(businessFile,'utf8'),business);
});

test('AS 列表与答复写法升级后原会话可续聊、分支和再次恢复，旧问答与引用保留',async t=>{
  const instructions=await files.readFile(new URL('./agent-instructions.md',import.meta.url),'utf8');
  const reports={get:async()=>{throw new Error('不应读取报告');}};
  for(const [label,previous] of [['AS 列表前',asListBefore],['答复写法前',styleBefore]])
  for(const [hadReports,hasReports] of [[false,false],[false,true],[true,true]])await t.test(`${label} ${hadReports} -> ${hasReports}`,async t=>{
    const original=await setup(t,[call('docs',{query:'名单口径'}),answer('已有名单，指标未知。')],
      {instructions:previous,reportService:hadReports?reports:undefined});
    await original.agent.ask('给出伊朗中断 AS 列表');
    const id=original.agent.id,file=original.agent.sdk.sessionFile;await original.agent.close();
    if(hadReports)await legacyReportBinding(file);
    await legacyExecuteBinding(file);
    const before=await readFile(file,'utf8'),businessFile=join(original.historyDir,id+'.json'),businessBefore=await readFile(businessFile,'utf8');
    const turns=JSON.parse(businessBefore).turns;
    const upgraded=await setup(t,[answer('按新规则继续。')],{historyDir:original.historyDir,resumeFile:file,reportService:hasReports?reports:undefined});
    assert.equal(upgraded.agent.id,id);assert.deepEqual(upgraded.agent.turns,turns);
    assert.equal(await readFile(businessFile,'utf8'),businessBefore);assert.ok((await readFile(file,'utf8')).startsWith(before));
    assert.equal((await upgraded.agent.ask('继续列出明细')).status,'completed');
    const prompt=pi.getCurrentSystemPrompt(upgraded.requests[0].context.messages);
    assert.ok(prompt.startsWith(instructions));assert.equal(prompt.includes(REPORT_INSTRUCTIONS),hasReports);
    assert.match(JSON.stringify(upgraded.requests[0].context.messages),/已有名单，指标未知/);assert.deepEqual(upgraded.errors,[]);
    await upgraded.agent.close();
    const resumed=await setup(t,[],{historyDir:original.historyDir,resumeFile:file,reportService:hasReports?reports:undefined});
    assert.equal(resumed.agent.id,id);assert.equal(resumed.agent.turns.length,2);assert.deepEqual(resumed.agent.turns[0],turns[0]);await resumed.agent.close();
    const confirmed=await readFile(file,'utf8'),confirmedBusiness=await readFile(businessFile,'utf8');
    const branch=await createDomeyeAgent({modelConfig:{provider:'deepseek',model:model.id,apiKey:KEY,thinkingLevel:'high'},apiBaseUrl,
      historyDir:original.historyDir,reportService:hasReports?reports:undefined,sdk:{resumeFile:file,forkTurnId:turns[0].id}});
    try{assert.notEqual(branch.id,id);assert.equal(branch.turns.length,0);}
    finally{await branch.close();}
    assert.equal(await readFile(file,'utf8'),confirmed);assert.equal(await readFile(businessFile,'utf8'),confirmedBusiness);
  });
});

test('固定数据简化兼容精确旧提示词和工具，保留历史与引用，当前工具不再承担恢复',async t=>{
  const instructions=await files.readFile(new URL('./agent-instructions.md',import.meta.url),'utf8');
  const reports={get:async()=>{throw new Error('不应读取报告');}};
  for(const [hadReports,hasReports] of [[false,false],[false,true],[true,true]]) await t.test(`${hadReports} -> ${hasReports}`,async t=>{
    const original=await setup(t,[read,answer('已有读取与引用原样保留。')],{instructions:fixedBefore,reportService:hadReports?reports:undefined});
    await original.agent.ask('此前的问题');
    const file=original.agent.sdk.sessionFile,businessFile=join(original.historyDir,original.agent.id+'.json');
    await original.agent.close();await legacyExecuteBinding(file);
    const before=await readFile(file,'utf8'),business=await readFile(businessFile,'utf8');
    const resumed=await setup(t,[read,answer('本轮已读取。')],{historyDir:original.historyDir,resumeFile:file,reportService:hasReports?reports:undefined});
    assert.equal(await readFile(businessFile,'utf8'),business);
    assert.ok((await readFile(file,'utf8')).startsWith(before));
    assert.deepEqual(resumed.agent.turns,JSON.parse(business).turns);
    const turn=await resumed.agent.ask('继续');assert.equal(turn.status,'completed',turn.error);
    assert.ok(pi.getCurrentSystemPrompt(resumed.requests[0].context.messages).startsWith(instructions));
    const binding=(await readFile(file,'utf8')).trim().split('\n').map(JSON.parse).findLast(e=>e.customType==='domeye_binding');
    assert.doesNotMatch(binding.data.identity.tools.find(tool=>tool.name==='execute').description,/requiredVersions|recoveryStopped/);
    assert.deepEqual(resumed.errors,[]);await resumed.agent.close();
    const twice=await setup(t,[],{historyDir:original.historyDir,resumeFile:file,reportService:hasReports?reports:undefined});
    assert.equal(twice.agent.turns.length,2);await twice.agent.close();
    // 错误工具说明不能借旧版兼容绕过完整身份检查。
    const entries=before.trim().split('\n').map(JSON.parse),legacy=entries.findLast(e=>e.customType==='domeye_binding');
    legacy.data.identity.tools.find(tool=>tool.name==='execute').description+=' 未批准的额外工具能力';
    legacy.data.sha256=createHash('sha256').update(JSON.stringify(legacy.data.identity)).digest('hex');
    const invalid=entries.map(e=>JSON.stringify(e)).join('\n')+'\n';
    await writeFile(file,invalid);await writeFile(businessFile,business);
    await assert.rejects(()=>createDomeyeAgent({modelConfig:{provider:'deepseek',model:model.id,apiKey:KEY,thinkingLevel:'high'},apiBaseUrl,
      historyDir:original.historyDir,reportService:hasReports?reports:undefined,sdk:{resumeFile:file}}),/绑定不同/);
    assert.equal(await readFile(file,'utf8'),invalid);assert.equal(await readFile(businessFile,'utf8'),business);
  });
});

test('空值合同升级兼容当前与历史回答规则，保留原转录、续聊及分支',async t=>{
  const reports={get:async()=>{throw new Error('不应读取报告');}};
  for(const [label,instructions,oldTools,oldReports] of [
    ['固定数据简化后',undefined,false,false],['固定数据简化前',fixedBefore,true,false],
    ['答复写法前',styleBefore,true,true],['AS 列表前',asListBefore,true,true],
  ]) for(const [hadReports,hasReports] of [[false,false],[false,true],[true,true]]) await t.test(`${label} ${hadReports} -> ${hasReports}`,async t=>{
    const original=await setup(t,[read,answer('原数据与引用保留，缺失仍为未知。')],{instructions,reportService:hadReports?reports:undefined});
    await original.agent.ask('升级前的问题');
    const id=original.agent.id,file=original.agent.sdk.sessionFile,businessFile=join(original.historyDir,id+'.json');
    await original.agent.close();
    if(oldTools)await legacyExecuteBinding(file);
    if(oldReports&&hadReports)await legacyReportBinding(file);
    await legacyContractBinding(file);
    const before=await readFile(file,'utf8'),business=await readFile(businessFile,'utf8'),turns=JSON.parse(business).turns;
    const resumed=await setup(t,[read,answer('继续读取，未知不当作零。')],{historyDir:original.historyDir,resumeFile:file,reportService:hasReports?reports:undefined});
    assert.equal(resumed.agent.id,id);assert.deepEqual(resumed.agent.turns,turns);
    assert.equal(await readFile(businessFile,'utf8'),business);assert.ok((await readFile(file,'utf8')).startsWith(before));
    assert.equal((await resumed.agent.ask('继续')).status,'completed');assert.deepEqual(resumed.errors,[]);await resumed.agent.close();
    const reopened=await setup(t,[],{historyDir:original.historyDir,resumeFile:file,reportService:hasReports?reports:undefined});
    assert.equal(reopened.agent.turns.length,2);assert.deepEqual(reopened.agent.turns[0],turns[0]);await reopened.agent.close();
    const latest=(await readFile(file,'utf8')).trim().split('\n').map(JSON.parse).findLast(entry=>entry.customType==='domeye_binding');
    assert.notEqual(latest.data.identity.apiSpecHash,createHash('sha256').update(contractBefore).digest('hex'));
    const confirmed=await readFile(file,'utf8');
    const branch=await createDomeyeAgent({modelConfig:{provider:'deepseek',model:model.id,apiKey:KEY,thinkingLevel:'high'},apiBaseUrl,
      historyDir:original.historyDir,reportService:hasReports?reports:undefined,sdk:{resumeFile:file,forkTurnId:turns[0].id}});
    try{assert.notEqual(branch.id,id);assert.equal(branch.turns.length,0);}finally{await branch.close();}
    assert.equal(await readFile(file,'utf8'),confirmed);
  });
});

test('业务 API 摘要与来源说明变化可恢复，其他提示词变化仍保留原记录并拒绝',async t=>{
  for(const [label,mutate] of [
    ['合同摘要',identity=>{identity.apiSpecHash='0'.repeat(64);}],
    ['来源说明',identity=>{identity.apiSourceSnapshot.source_commit='other-source';}],
    ['提示词',identity=>{identity.systemPrompt+='\n其他未批准规则';}],
  ]) await t.test(label,async t=>{
    const original=await setup(t,[answer('已有记录。')]);await original.agent.ask('原问题');
    const file=original.agent.sdk.sessionFile,businessFile=join(original.historyDir,original.agent.id+'.json');await original.agent.close();
    await legacyContractBinding(file,mutate);const before=await readFile(file,'utf8'),business=await readFile(businessFile,'utf8');
    const restore=()=>createDomeyeAgent({modelConfig:{provider:'deepseek',model:model.id,apiKey:KEY,thinkingLevel:'high'},apiBaseUrl,
      historyDir:original.historyDir,sdk:{resumeFile:file}});
    if(label==='提示词'){
      await assert.rejects(restore,/绑定不同/);
      assert.equal(await readFile(file,'utf8'),before);
    }else{
      const resumed=await restore();
      try{assert.deepEqual(resumed.turns,JSON.parse(business).turns);}
      finally{await resumed.close();}
      assert.ok((await readFile(file,'utf8')).startsWith(before));
    }
    assert.equal(await readFile(businessFile,'utf8'),business);
  });
});

test('旧回答规则兼容不放行其他旧提示词，拒绝时保留原会话',async t=>{
  for(const [label,previous] of [['AS 列表前',asListBefore],['答复写法前',styleBefore]])await t.test(label,async t=>{
    const original=await setup(t,[answer('保留原回答。')],{instructions:previous+'\n另一项未批准规则。\n'});
    await original.agent.ask('原问题');const file=original.agent.sdk.sessionFile,businessFile=join(original.historyDir,original.agent.id+'.json');await original.agent.close();
    const before=await Promise.all([readFile(file,'utf8'),readFile(businessFile,'utf8')]);active.instructions=undefined;
    await assert.rejects(()=>createDomeyeAgent({modelConfig:{provider:'deepseek',model:model.id,apiKey:KEY,thinkingLevel:'high'},apiBaseUrl,
      historyDir:original.historyDir,sdk:{resumeFile:file}}),/绑定不同/);
    assert.deepEqual(await Promise.all([readFile(file,'utf8'),readFile(businessFile,'utf8')]),before);assert.equal(original.requests.length,1);
  });
});

async function webFixture(t,steps,historyDir,models) {
  historyDir??=await mkdtemp(join(tmpdir(),'domeye-resume-web-'));
  t.after(()=>rm(historyDir,{recursive:true,force:true}));
  const h=active={steps,requests:[],errors:[],historyDir};
  const service=await createChatServer({modelConfig:{provider:'deepseek',model:model.id,apiKey:KEY,thinkingLevel:'high'},apiBaseUrl,historyDir,models});
  const origin=await service.listen(0);t.after(()=>service.close());
  const get=path=>fetch(origin+path).then(r=>r.json());
  const post=(path,value={})=>fetch(origin+path,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(value)});
  const ask=async(id,question)=>{const response=await post('/api/chat',{sessionId:id,question});assert.equal(response.status,200);return (await response.text()).trim().split('\n').map(line=>JSON.parse(line));};
  return {h,service,origin,get,post,ask,historyDir};
}

test('编辑中间问题创建完整 SDK 分支，排除后续上下文，原两份记录字节不变',async t=>{
  const web=await webFixture(t,[answer('共同历史回答'),answer('将被替换的回答'),answer('未来内容不能泄漏'),answer('分支回答'),answer('原会话还能续问')]);
  const original=await web.post('/api/session').then(r=>r.json());
  await web.ask(original.id,'保留的前置约束：Unknown');
  await web.ask(original.id,'原问题');await web.ask(original.id,'原分支之后的问题');
  const saved=JSON.parse(await readFile(join(web.historyDir,original.id+'.json'),'utf8'));
  const raw=await readFile(join(web.historyDir,original.id+'.json'),'utf8'),sdkRaw=await readFile(saved.sdk.session_file,'utf8');
  const forkResponse=await web.post('/api/session/'+original.id+'/fork',{turnId:saved.turns[1].id});assert.equal(forkResponse.status,201);
  const fork=await forkResponse.json();assert.notEqual(fork.id,original.id);assert.equal(fork.turns.length,1);assert.equal(fork.context.branchFrom.sessionId,original.id);
  const result=await web.ask(fork.id,'编辑后的新问题');assert.equal(result.at(-1).turn.status,'completed');
  const modelContext=JSON.stringify(web.h.requests[3].context);assert.match(modelContext,/共同历史回答/);assert.match(modelContext,/编辑后的新问题/);
  assert.doesNotMatch(modelContext,/将被替换的回答|未来内容不能泄漏|原分支之后的问题/);
  assert.equal(await readFile(join(web.historyDir,original.id+'.json'),'utf8'),raw);assert.equal(await readFile(saved.sdk.session_file,'utf8'),sdkRaw);
  const back=await web.post('/api/session/'+original.id+'/resume').then(r=>r.json());assert.equal(back.id,original.id);assert.equal(back.turns.length,3);
  await web.ask(original.id,'原会话继续');assert.match(JSON.stringify(web.h.requests[4].context),/未来内容不能泄漏/);
  const first=await web.post('/api/session/'+original.id+'/fork',{turnId:saved.turns[0].id}).then(r=>r.json());assert.equal(first.turns.length,0);
  const firstFile=JSON.parse(await readFile(join(web.historyDir,first.id+'.json'),'utf8')).sdk.session_file;
  assert.ok((await readFile(firstFile,'utf8')).endsWith('\n'));
  assert.equal((await web.post('/api/session/'+original.id+'/fork',{turnId:randomUUID()})).status,404);
  assert.equal((await web.get('/api/session')).id,first.id);
  assert.deepEqual(web.h.errors,[]);
});

test('附件进入真实模型上下文、页行引用可追溯，重启和分支继承附件，其他会话不能借用',async t=>{
  const citeAnswer=context=>{const text=JSON.stringify(context);const id=text.match(/\[来源:(S[0-9a-f]{16})\]/)?.[1];assert.ok(id);return answer('样本是 Unknown。 [来源:'+id+']');};
  const web=await webFixture(t,[citeAnswer,citeAnswer]);
  const original=await web.post('/api/session').then(r=>r.json());
  const upload=await web.post('/api/attachments',{sessionId:original.id,name:'观察记录.md',base64:Buffer.from('第一行：RRC25\n第二行：Unknown\n不要把未知补零。').toString('base64')});assert.equal(upload.status,201);
  const attachment=await upload.json();assert.ok(attachment.sha256);
  const response=await web.post('/api/chat',{sessionId:original.id,question:'附件记录了什么？',attachmentIds:[attachment.id]});assert.equal(response.status,200);
  const turn=(await response.text()).trim().split('\n').map(JSON.parse).at(-1).turn;
  assert.equal(turn.attachments[0].id,attachment.id);assert.equal(turn.sources[0].kind,'attachment');assert.match(JSON.stringify(web.h.requests[0].context),/第二行：Unknown/);
  const sourcePath='/api/history/'+original.id+'/turns/'+turn.id+'/sources/'+turn.sources[0].id;
  const source=await web.get(sourcePath);assert.match(source.text,/2: 第二行/);assert.match(source.locator,/1–3 行/);assert.equal(source.version,attachment.sha256);
  assert.equal((await fetch(web.origin+'/api/attachments/'+attachment.id+'/download?sessionId='+original.id)).headers.get('content-type'),'application/octet-stream');
  const other=await web.post('/api/session').then(r=>r.json());
  assert.equal((await web.post('/api/chat',{sessionId:other.id,question:'非法借用',attachmentIds:[attachment.id]})).status,404);
  const fork=await web.post('/api/session/'+original.id+'/fork',{turnId:turn.id}).then(r=>r.json());assert.equal(fork.turns.length,0);
  const sent=await web.post('/api/chat',{sessionId:fork.id,question:'编辑附件问题',attachmentIds:[attachment.id]});assert.equal(sent.status,200);await sent.text();
  assert.match(JSON.stringify(web.h.requests[1].context),/第二行：Unknown/);assert.doesNotMatch(JSON.stringify(web.h.requests[1].context),/样本是 Unknown/);
  await web.service.close();const reopened=await webFixture(t,[],web.historyDir);
  assert.deepEqual(await reopened.get(sourcePath),source);
  const resumed=await reopened.post('/api/session/'+fork.id+'/resume').then(r=>r.json());assert.equal(resumed.turns[0].attachments[0].id,attachment.id);
  assert.equal((await fetch(reopened.origin+'/api/attachments/'+attachment.id+'/download?sessionId='+fork.id)).status,200);
});

test('真实 HTTP 和业务说明的引用只对应读取时快照，公开历史不含私有推理',async t=>{
  const web=await webFixture(t,[read,call('docs',{query:'Unknown'}),context=>{
    const ids=[...JSON.stringify(context).matchAll(/\[来源:(S[0-9a-f]{16})\]/g)].map(match=>match[1]);assert.ok(ids.length>=2);
    return answer('当前样本 Unknown。 '+ids.map(id=>'[来源:'+id+']').join(' '));
  }]);
  const session=await web.post('/api/session').then(r=>r.json());const turn=(await web.ask(session.id,'核对样本与定义')).at(-1).turn;
  assert.deepEqual(turn.sources.map(source=>source.kind),['api','document']);assert.equal(turn.sources.some(source=>'text'in source),false);
  const apiSource=await web.get('/api/history/'+session.id+'/turns/'+turn.id+'/sources/'+turn.sources[0].id);assert.match(apiSource.text,/fixture-v1/);assert.match(apiSource.text,/not_available/);
  assert.equal((await fetch(web.origin+'/api/history/'+session.id+'/turns/'+turn.id+'/sources/S0000000000000000')).status,404);
  const history=await web.get('/api/history/'+session.id);assert.equal('reasoning'in history.turns[0],false);assert.equal('events'in history.turns[0],false);
});

const multiModels={defaultModel:'deepseek-v4-pro',models:[
  {provider:'deepseek',model:'deepseek-v4-pro',apiKey:KEY,thinkingLevel:'high'},
  {provider:'deepseek',model:'deepseek-flash',apiKey:KEY,thinkingLevel:'high'},
  {provider:'zai',model:'glm-5.3-flashx',apiKey:'synthetic-zai-key',thinkingLevel:'high'},
]};
test('本地 Qwen 可经真实 SDK 切入、保留上下文和重启恢复，再切回云模型',async t=>{
  const localModels={...multiModels,models:[...multiModels.models,
    {provider:'llamacpp',model:'qwen3.8-27b',apiKey:'synthetic-qwen-key',baseUrl:'http://127.0.0.1:18081/v1',thinkingLevel:'high'}]};
  const w=await webFixture(t,[answer('原回答：数量未知。'),answer('本地模型保留原约束。')],undefined,localModels);
  const original=await w.post('/api/session').then(r=>r.json());await w.ask(original.id,'不要将缺失值补零');
  const switched=await w.post('/api/session/model',{sessionId:original.id,modelId:'qwen3.8-27b'});
  assert.equal(switched.status,200);
  const local=await switched.json();assert.equal(local.id,original.id);assert.equal(local.model.provider,'llamacpp');
  assert.equal(w.h.requests.length,1,'切换不得调用模型');
  assert.equal((await w.ask(local.id,'继续')).at(-1).turn.status,'completed');
  assert.equal(w.h.requests[1].apiKey,'synthetic-qwen-key');
  assert.ok(JSON.stringify(w.h.requests[1].context).includes('不要将缺失值补零'));
  await w.service.close();
  const restored=await webFixture(t,[answer('恢复后继续。'),answer('切回云模型后继续。')],w.historyDir,localModels);
  const resumed=await restored.post('/api/session/'+local.id+'/resume').then(r=>r.json());
  assert.equal(resumed.model.id,'qwen3.8-27b');assert.equal(resumed.turns.length,2);
  assert.equal((await restored.ask(local.id,'恢复后继续')).at(-1).turn.status,'completed');
  assert.equal((await restored.post('/api/session/model',{sessionId:local.id,modelId:'deepseek-flash'})).status,200);
  assert.equal((await restored.ask(local.id,'切回后继续')).at(-1).turn.status,'completed');
  assert.deepEqual(restored.h.requests.map(request=>request.provider),['llamacpp','deepseek']);
  assert.deepEqual(restored.h.errors,[]);
});
test('同一会话跨模型与提供方切换：旧轮身份保留，新模型接收上下文，重启恢复',async t=>{
  const w=await webFixture(t,[answer('保留最早约束 Unknown。'),answer('换模型接着回答。'),answer('跨提供方继续。')],undefined,multiModels);
  const initial=await w.post('/api/session',{modelId:'glm-5.3-flashx'}).then(r=>r.json());await w.ask(initial.id,'最早约束是 RRC25');
  let changed=await w.post('/api/session/model',{sessionId:initial.id,modelId:'deepseek-flash'}).then(r=>r.json());
  assert.equal(changed.id,initial.id);assert.equal(changed.model.id,'deepseek-flash');assert.equal(changed.turns.length,1);assert.equal(w.h.requests.length,1);
  const second=(await w.ask(initial.id,'切换后继续')).at(-1);assert.equal(second.turn.model.id,'deepseek-flash');
  assert.equal(w.h.requests[1].model,'deepseek-flash');assert.ok(JSON.stringify(w.h.requests[1].context).includes('最早约束是 RRC25'));
  changed=await w.post('/api/session/model',{sessionId:initial.id,modelId:'glm-5.3-flashx'}).then(r=>r.json());assert.equal(changed.model.id,'glm-5.3-flashx');
  const third=(await w.ask(initial.id,'跨提供方继续')).at(-1);assert.equal(third.turn.model.provider,'zai');assert.equal(third.turn.status,'completed');
  assert.equal(w.h.requests[2].apiKey,'synthetic-zai-key');assert.ok(JSON.stringify(w.h.requests[2].context).includes('保留最早约束 Unknown'));
  const history=await w.get('/api/history/'+initial.id);assert.deepEqual(history.turns.map(turn=>turn.model.id),['glm-5.3-flashx','deepseek-flash','glm-5.3-flashx']);
  assert.ok(w.h.requests.every(item=>item.reasoning==='high'));assert.deepEqual(w.h.errors,[]);await w.service.close();
  const restored=await webFixture(t,[answer('重启后仍保留上下文。')],w.historyDir,multiModels);
  const resumed=await restored.post('/api/session/'+initial.id+'/resume').then(r=>r.json());assert.equal(resumed.id,initial.id);assert.equal(resumed.model.id,'glm-5.3-flashx');
  assert.equal((await restored.ask(initial.id,'重启继续')).at(-1).turn.status,'completed');
  assert.equal(restored.h.requests[0].provider,'zai');assert.ok(JSON.stringify(restored.h.requests[0].context).includes('最早约束是 RRC25'));
});

test('模型切换保存失败回退旧模型与绑定；未知模型及在途切换不触发额外调用',async t=>{
  const w=await webFixture(t,[answer('旧答案'),answer('仍用旧模型')],undefined,multiModels);
  const session=await w.post('/api/session').then(r=>r.json());await w.ask(session.id,'原始问题');
  const saved=await readFile(join(w.historyDir,session.id+'.json'),'utf8');
  failNextRename=true;
  assert.equal((await w.post('/api/session/model',{sessionId:session.id,modelId:'glm-5.3-flashx'})).status,409);
  assert.equal(await readFile(join(w.historyDir,session.id+'.json'),'utf8'),saved);
  assert.equal((await w.get('/api/session')).model.id,'deepseek-flash');
  assert.equal((await w.post('/api/session/model',{sessionId:session.id,modelId:'unavailable'})).status,400);
  assert.equal((await w.post('/api/session/model',{sessionId:session.id,modelId:'deepseek-flash',apiKey:'inject'})).status,400);
  assert.equal(w.h.requests.length,1);await w.ask(session.id,'继续旧模型');assert.equal(w.h.requests[1].model,'deepseek-flash');
  await w.post('/api/session');assert.equal((await w.post('/api/session/'+session.id+'/resume').then(r=>r.json())).id,session.id);
  let started;const ready=new Promise(done=>started=done);w.h.steps.push({...answer('等待取消'),wait:true,started});
  const pending=w.ask(session.id,'在途问题');await ready;
  assert.equal((await w.post('/api/session/model',{sessionId:session.id,modelId:'deepseek-flash'})).status,409);
  await w.post('/api/stop',{sessionId:session.id});assert.equal((await pending).at(-1).turn.status,'cancelled');assert.equal(w.h.requests.length,3);
});

test('旧 GLM 地址绑定不静默迁移，拒绝续接时保留两份历史且不请求模型',async t=>{
  // 在临时历史中保存旧地址绑定；新登记只切换传输地址，不改写历史绑定。
  const h=await setup(t,[answer('旧 GLM 人工历史')]);
  const oldConfig={provider:'zai',model:'glm-5.3-flashx',apiKey:'synthetic-zai-key',baseUrl:'https://open.bigmodel.cn/api/paas/v4'};
  await h.agent.setModel(oldConfig);assert.equal((await h.agent.ask('保留旧问题')).status,'completed');
  const file=h.agent.sdk.sessionFile,businessFile=join(h.historyDir,h.agent.id+'.json');await h.agent.close();
  const before=await Promise.all([readFile(file,'utf8'),readFile(businessFile,'utf8')]);
  const config=selectModel(modelRegistry(oldConfig));assert.equal(config.baseUrl,'https://open.bigmodel.cn/api/v1');
  await assert.rejects(()=>createDomeyeAgent({modelConfig:config,apiBaseUrl,historyDir:h.historyDir,sdk:{resumeFile:file}}),/绑定不同/);
  assert.deepEqual(await Promise.all([readFile(file,'utf8'),readFile(businessFile,'utf8')]),before);
  assert.equal(h.requests.length,1);assert.deepEqual(h.errors,[]);
});

test('网页技能目录只暴露公开信息；显式命令注入冻结技能，未知命令不调用模型',async t=>{
  const w=await webFixture(t,[answer('按技能核对证据。')]);const session=await w.post('/api/session').then(r=>r.json());
  const list=await w.get('/api/skills');assert.equal(list.sessionId,session.id);assert.equal(list.skills[0].command,'/skill:bgp-event-report');
  assert.ok(!JSON.stringify(list).includes('filePath'));assert.ok(!JSON.stringify(list).includes(w.historyDir));
  for(const question of ['/skill:missing 试试','/skill:../../etc/passwd 试试','/skill:bgp-event-report','/unknown','/help']){
    assert.equal((await w.post('/api/chat',{sessionId:session.id,question})).status,400);
  }
  assert.equal(w.h.requests.length,0);assert.equal((await w.get('/api/session')).turns.length,0);
  const question='/skill:bgp-event-report 按证据解释 RRC25 的观察边界';
  const turn=(await w.ask(session.id,question)).at(-1).turn;assert.equal(turn.status,'completed');assert.equal(turn.question,question);assert.equal(turn.skill,'bgp-event-report');
  const prompt=JSON.stringify(w.h.requests[0].context);assert.ok(prompt.includes('形成事件叙述'));assert.ok(prompt.includes('按证据解释 RRC25'));
  // 显式命令仍注入技能原文；系统提示不列技能目录（普通问答不自动读取技能）。
  assert.ok(!prompt.includes('available_skills'));
  const raw=JSON.parse(await readFile(join(w.historyDir,session.id+'.json'),'utf8'));assert.ok(raw.turns[0].events.some(e=>e.type==='skill_invoked'&&e.value.sha256));
  assert.ok(!JSON.stringify(turn).includes('<skill'));assert.deepEqual(w.h.errors,[]);
});

test('会话搜索覆盖旧轮问题并在排序截取前过滤',async t=>{
  const w=await webFixture(t,[answer('甲'),answer('乙')]);const session=await w.post('/api/session').then(r=>r.json());
  await w.ask(session.id,'最初的问题');await w.ask(session.id,'后来追问 RRC25');
  // 较早会话落在默认目录之外，搜索仍须先匹配全文问题再截取 80 条。
  await files.utimes(join(w.historyDir,session.id+'.json'),new Date('2020-01-01'),new Date('2020-01-01'));
  for(let i=0;i<81;i++){
    const id=randomUUID();await writeFile(join(w.historyDir,id+'.json'),JSON.stringify({id,turns:[{question:'较新的无关问题',status:'completed',answer:'固定回答'}]}));
  }
  const recent=await w.get('/api/history');assert.equal(recent.records.length,80);assert.ok(!recent.records.some(item=>item.id===session.id));
  assert.equal((await w.get('/api/history?q=rrc25')).records[0].id,session.id);
  assert.equal((await w.get('/api/history?q=不存在')).records.length,0);
});

test('HTTP 多会话切换不串上下文，服务重启后原标识恢复，空会话也持久保存',async t=>{
  const w=await webFixture(t,[answer('会话甲的边界为 Unknown。'),answer('会话乙的独立问题。'),answer('继续甲。')]);
  const a=await w.post('/api/session').then(r=>r.json());
  const empty=(await w.get('/api/history')).records.find(r=>r.id===a.id);assert.equal(empty.count,0);
  assert.equal((await w.ask(a.id,'甲：只讨论 RRC25')) .at(-1).turn.status,'completed');
  const b=await w.post('/api/session').then(r=>r.json());await w.ask(b.id,'乙：其他话题');
  assert.equal((await w.post('/api/chat',{sessionId:a.id,question:'过期标签页'})).status,409);
  const resumed=await w.post('/api/session/'+a.id+'/resume').then(r=>r.json());assert.equal(resumed.id,a.id);assert.equal(resumed.turns.length,1);
  await w.ask(a.id,'接着甲说');
  assert.ok(JSON.stringify(w.h.requests[2].context).includes('甲：只讨论 RRC25'));
  assert.ok(!JSON.stringify(w.h.requests[2].context).includes('乙：其他话题'));
  const blank=await w.post('/api/session').then(r=>r.json());await w.service.close();
  const restarted=await webFixture(t,[answer('重启后继续甲。')],w.historyDir);
  assert.equal((await restarted.get('/api/session')).id,null);
  const restoredBlank=await restarted.post('/api/session/'+blank.id+'/resume').then(r=>r.json());assert.equal(restoredBlank.id,blank.id);assert.equal(restoredBlank.turns.length,0);
  assert.equal((await restarted.post('/api/session/'+a.id+'/resume').then(r=>r.json())).turns.length,2);
  const events=await restarted.ask(a.id,'重启后接着问');assert.equal(events.at(-1).turn.status,'completed');
  assert.ok(JSON.stringify(restarted.h.requests[0].context).includes('甲：只讨论 RRC25'));
  assert.ok(!JSON.stringify(restarted.h.requests[0].context).includes('乙：其他话题'));assert.deepEqual(restarted.h.errors,[]);
});

test('旧版会话导入为可续聊记录，保留原件与来源提示，导入会话可再次恢复',async t=>{
  const old=await setup(t,[answer('历史数量为 Unknown，单位是 /24 块。'),answer('保持 RRC25 范围。')],{sdk:false});await old.agent.ask('历史问题');await old.agent.ask('历史追问');await old.agent.close();
  const source=join(old.historyDir,old.agent.id+'.json'),legacy=JSON.parse(await readFile(source,'utf8'));
  for(const turn of legacy.turns)delete turn.id;
  const original=JSON.stringify(legacy);await writeFile(source,original);
  const w=await webFixture(t,[answer('重新核对该数量。')],old.historyDir);
  assert.equal((await w.get('/api/history/'+old.agent.id)).readOnly,false);
  const resumed=await w.post('/api/session/'+old.agent.id+'/resume').then(r=>r.json());
  assert.equal(resumed.turns.length,2);assert.equal(new Set(resumed.turns.map(turn=>turn.id)).size,2);
  assert.notEqual(resumed.id,old.agent.id);assert.equal(resumed.context.continuedFrom,old.agent.id);assert.equal(resumed.context.historyMode,'imported');
  assert.equal((await w.ask(resumed.id,'接着之前的问题')).at(-1).turn.status,'completed');
  assert.ok(JSON.stringify(w.h.requests[0].context).includes('缺少原工具上下文'));
  assert.ok(JSON.stringify(w.h.requests[0].context).includes('历史数量为 Unknown'));
  assert.equal(await readFile(source,'utf8'),original);
  await w.post('/api/session');const again=await w.post('/api/session/'+resumed.id+'/resume').then(r=>r.json());
  assert.equal(again.turns.length,3);assert.equal(again.id,resumed.id);assert.equal(again.context.continuedFrom,old.agent.id);
});

test('旧批次导入后可编辑首条问题并分支，原件和导入记录均保留',async t=>{
  // 重现部署检查遇到的旧完成问答及取消轮次；首条分支不得携带原问题和后续内容。
  const w=await webFixture(t,[answer('编辑后的完整回答。')]);
  const id=randomUUID(),path=join(w.historyDir,id+'.json');
  const original=JSON.stringify({id,provider:'deepseek',model:model.id,api_base_url:apiBaseUrl,
    dataset:{id:'three-day',label:'旧批次'},turns:[
      {id:randomUUID(),question:'旧批次原问题',answer:'旧批次原答案',status:'completed'},
      {id:randomUUID(),question:'后续取消问题',answer:'',status:'cancelled'},
    ]});
  await writeFile(path,original);
  const restored=await w.post('/api/session/'+id+'/resume').then(r=>r.json());assert.equal(restored.turns.length,2);
  const importedPath=join(w.historyDir,restored.id+'.json'),imported=await readFile(importedPath,'utf8');
  const transcript=JSON.parse(imported).sdk.session_file,transcriptBefore=await readFile(transcript,'utf8');
  const response=await w.post('/api/session/'+restored.id+'/fork',{turnId:restored.turns[0].id});
  assert.equal(response.status,201);const branch=await response.json();assert.equal(branch.turns.length,0);
  assert.notEqual(branch.id,restored.id);assert.equal(branch.context.branchFrom.sessionId,restored.id);
  assert.equal((await w.ask(branch.id,'编辑后的新问题')).at(-1).turn.status,'completed');
  assert.doesNotMatch(JSON.stringify(w.h.requests[0].context),/旧批次原问题|旧批次原答案|后续取消问题/);
  assert.equal(await readFile(path,'utf8'),original);assert.equal(await readFile(importedPath,'utf8'),imported);
  assert.equal(await readFile(transcript,'utf8'),transcriptBefore);
  assert.equal((await w.post('/api/session/'+restored.id+'/resume').then(r=>r.json())).turns.length,2);
});

test('恢复入口拒绝客户端路径、坏转录与绑定变化，失败保留当前会话及原记录',async t=>{
  const w=await webFixture(t,[answer('保留甲。')]);const a=await w.post('/api/session').then(r=>r.json());await w.ask(a.id,'甲');
  const path=join(w.historyDir,a.id+'.json'),raw=await readFile(path,'utf8'),saved=JSON.parse(raw);
  const b=await w.post('/api/session').then(r=>r.json());
  assert.equal((await w.post('/api/session/'+a.id+'/resume',{resumeFile:'/tmp/injected'})).status,400);
  await writeFile(path,JSON.stringify({...saved,api_base_url:'http://127.0.0.1:1'}));
  assert.equal((await w.post('/api/session/'+a.id+'/resume')).status,409);
  assert.equal((await w.get('/api/session')).id,b.id);
  await writeFile(path,raw);await writeFile(saved.sdk.session_file,(await readFile(saved.sdk.session_file,'utf8'))+'{"incomplete":');
  assert.equal((await w.post('/api/session/'+a.id+'/resume')).status,409);
  assert.equal((await w.get('/api/session')).id,b.id);assert.equal(await readFile(path,'utf8'),raw);
  assert.equal((await w.get('/api/history/'+a.id)).turns[0].answer,'保留甲。');
});

test('相同 fixture 的三业务工具、模型配置、原始回执与 Unknown 在两条真实循环中保持一致',async t=>{
  const outputs=[];
  for(const sdk of [false,true]){
    const h=await setup(t,[call('docs',{query:'单位与 Unknown'}),call('search',{selections:[{operationId:'getHealth'}]}),read,answer('RRC25 局部覆盖，/24 块数量未知。')],{sdk});
    const turn=await h.agent.ask('查询这批数据的状态和单位');
    assert.equal(turn.status,'completed',turn.error);assert.deepEqual(h.errors,[]);
    assert.deepEqual(trace(turn),['docs','search','execute']);assert.equal(h.requests.length,4);
    assert.ok(turn.events.some(e=>e.type==='http' && JSON.stringify(e).includes('fixture-v1')),JSON.stringify(turn.events.filter(e=>e.type==='tool_result')));
    assert.ok(JSON.stringify(turn.events).includes('not_available'));
    assert.ok(JSON.stringify(turn.events).includes('"count":null'));
    outputs.push({answer:turn.answer,tools:trace(turn),config:h.requests.map(({maxTokens,reasoning})=>({maxTokens,reasoning}))});
    if(sdk){
      assert.ok(h.requests.every(r=>r.maxRetries===0));
      const raw=await readFile(h.agent.sdk.sessionFile,'utf8');
      assert.ok(raw.includes('fixture-v1'));assert.ok(raw.includes('not_available'));assert.ok(!raw.includes(KEY));
      assert.equal((await stat(h.agent.sdk.sessionFile)).mode&0o777,0o600);
    }
    await h.agent.close();
  }
  assert.deepEqual(outputs[0],outputs[1]);
});

// 2026-10-12 决定：普通问答不开放技能 read（评测中 GLM 曾自行试读 skills 目录与工作区文件），只在 /skill: 命令轮开放。
// 与 Responses 适配器相同的取法：工具有删减时，请求的 tools 字段为转录声明的当前工具。
const activeTools=request=>pi.resolveTranscriptTools(request.context.messages,false).requestTools.map(tool=>tool.name);
// 工具增减记入转录的系统消息；渲染给支持中途系统消息的提供方（DeepSeek）时不得附带额外提示文本。
const loadoutText=request=>request.context.messages.filter((m,i)=>i>0&&m.role==='system').map(pi.renderSystemMessageUpdate).join('');
test('SDK 技能已发现但不在系统提示中列出；普通问答不开放 read，只在 /skill: 命令轮开放；没有默认编码工具；切换与重开由真实转录恢复',async t=>{
  const h=await setup(t,[],{skillCommands:true});
  const skill=h.agent.sdk.skills.find(s=>s.name==='bgp-event-report');assert.ok(skill);
  const reference=join(dirname(skill.filePath),'references','术语与统计口径.md');
  h.steps=[call('read',{path:skill.filePath}),answer('普通问答不读取技能，观测量未知。'),
    call('read',{path:reference}),answer('已按技能参考核对单位。'),
    answer('仍沿用上题 RRC25 与 fixture-v1。')];
  const first=await h.agent.ask('按 BGP 报告方法核对状态');assert.equal(first.status,'completed',first.error);
  const initial=JSON.stringify(h.requests[0].context);
  // 系统提示不列技能目录与“用 read 加载技能”的引导；普通问答的工具只有业务工具。
  assert.ok(!initial.includes('bgp-event-report'));assert.ok(!initial.includes('available_skills'));
  assert.ok(!initial.includes('Use the read tool to load a skill'));assert.ok(!initial.includes('形成事件叙述'));
  assert.deepEqual(h.requests[0].context.messages.find(m=>m.role==='system').toolsAdded.map(t=>t.name),['docs','search','execute']);
  assert.deepEqual(activeTools(h.requests[0]),['docs','search','execute']);
  // 模型仍试图调用 read 时，SDK 报工具不存在，宿主不读取任何技能文件。
  assert.ok(h.requests[1].context.messages.some(m=>m.role==='toolResult'&&m.isError&&JSON.stringify(m).includes('Tool read not found')));
  assert.ok(!first.events.some(e=>e.type==='skill_read'));
  const second=await h.agent.ask('/skill:bgp-event-report 按术语核对单位');assert.equal(second.status,'completed',second.error);
  assert.deepEqual(activeTools(h.requests[2]),['docs','search','execute','read']);
  assert.ok(JSON.stringify(h.requests[2].context).includes('形成事件叙述'));
  assert.ok(second.events.some(e=>e.type==='skill_read'&&e.value.path===reference));
  const third=await h.agent.ask('接着解释限制');assert.equal(third.status,'completed',third.error);
  assert.deepEqual(activeTools(h.requests[4]),['docs','search','execute']);
  assert.equal(loadoutText(h.requests[4]),'');
  assert.deepEqual(h.requests[4].context.messages.filter(m=>m.role==='system').map(m=>[(m.toolsAdded??[]).map(t=>t.name),(m.toolsRemoved??[]).map(t=>t.name)]),
    [[['docs','search','execute'],[]],[['read'],[]],[[],['read']]]);
  // 上一轮的 read 调用与结果仍在历史中，本轮只是不再开放该工具。
  assert.ok(JSON.stringify(h.requests[4].context).includes('已按技能参考核对单位'));
  assert.ok(h.requests[4].context.messages.some(m=>m.role==='assistant'&&m.content.some(part=>part.type==='toolCall'&&part.name==='read')));
  const sessionFile=h.agent.sdk.sessionFile,id=h.agent.id;
  await h.agent.close();
  const restored=await setup(t,[answer('恢复后仍保持未知。')],{historyDir:h.historyDir,resumeFile:sessionFile,skillCommands:true});
  assert.equal(restored.agent.id,id);assert.equal(restored.agent.turns.length,3);
  const fourth=await restored.agent.ask('继续刚才的判断');assert.equal(fourth.status,'completed',fourth.error);
  assert.deepEqual(activeTools(restored.requests[0]),['docs','search','execute']);
  assert.ok(JSON.stringify(restored.requests[0].context).includes('仍沿用上题 RRC25'));
  assert.equal(restored.agent.turns.length,4);assert.deepEqual([...h.errors,...restored.errors],[]);
});

test('技能读取拒绝任意文件和路径穿越',async t=>{
  const h=await setup(t,[call('read',{path:'/etc/passwd'}),answer('无法读取。')],{skillCommands:true});
  assert.equal((await h.agent.ask('/skill:bgp-event-report 读取无关文件')).status,'completed');
  const results=h.requests[1].context.messages.filter(m=>m.role==='toolResult');
  assert.ok(results.some(m=>m.isError && JSON.stringify(m).includes('只允许读取')));
});

test('错误、长度与上下文溢出不触发 SDK 重试、续写或压缩',async t=>{
  for(const sdk of [false,true])for(const stopReason of ['error','length']){
    const h=await setup(t,[{...answer('片段'),stopReason,errorMessage:'429 overloaded context window exceeded'}],{sdk});
    const turn=await h.agent.ask('人工失败');assert.equal(turn.status,'failed');assert.equal(turn.answer,'');
    assert.equal(h.requests.length,1);assert.deepEqual(h.errors,[]);await h.agent.close();
  }
});

test('普通问答第 18 次工具后仅有一次无工具收尾，下一轮及恢复后重新开放工具',async t=>{
  for(const sdk of [false,true]){
    const steps=Array.from({length:18},(_,i)=>call('execute',{code:'async () => 1'},`limit-${i}`));
    const h=await setup(t,[...steps,answer('已取得部分结果，其余内容尚未查到。'),read,answer('下一轮可读取。')],{sdk});
    const turn=await h.agent.ask('人工循环');assert.equal(turn.status,'completed',turn.error);
    assert.equal(turn.finalization.state,'completed');assert.equal(turn.timings.models.at(-1).phase,'finalization');
    assert.doesNotMatch(turn.answer,/\bUnknown\b/);
    assert.equal(h.requests.length,19);assert.equal(h.requests.at(-1).maxTokens,8192);
    assert.ok(h.requests.slice(0,18).every(request=>request.reasoning==='high'));
    assert.equal(h.requests.at(-1).reasoning,'low');
    assert.ok(h.requests.at(-1).context.messages.every(message=>!message.toolsAdded?.length));
    assert.equal(turn.events.filter(e=>e.type==='tool_result').length,18);
    assert.equal((await h.agent.ask('下一题')).status,'completed');
    assert.equal(h.requests.at(-1).reasoning,'high');
    assert.ok(h.requests[19].context.messages.some(message=>message.toolsAdded?.some(tool=>tool.name==='execute')));
    const resumeFile=h.agent.sdk?.sessionFile;
    await h.agent.close();
    if(sdk){const restored=await setup(t,[read,answer('恢复后可以取数。')],{historyDir:h.historyDir,resumeFile});
      assert.equal((await restored.agent.ask('恢复追问')).status,'completed');assert.deepEqual(restored.errors,[]);await restored.agent.close();}
    assert.deepEqual(h.errors,[]);
  }
});

test('SDK 收尾保留本轮成功与失败原文，排除旧助手文本并沿用追问对象',async t=>{
  const overview=i=>call('execute',{code:'async () => domeye.request({method:"GET",path:"/api/v1/core-overview",query:{version:"fixture-v1"}})'},`overview-${i}`);
  const h=await setup(t,[answer('旧助手文字不能作为收尾证据。'),
    ...Array.from({length:18},(_,i)=>i<2?overview(i):i===2?read:call('docs',{query:'Unknown'},`docs-${i}`)),
    context=>{
      const user=JSON.parse(context.messages.at(-1).content);
      assert.match(JSON.stringify(user.previousQuestions),/原问题对象/);
      assert.equal(user.question,'继续查这个对象');
      assert.equal(JSON.stringify(context).includes('旧助手文字'),false);
      assert.equal(JSON.stringify(context).includes('98765432'),true);
      assert.equal(user.unavailableSourceCount,0);
      assert.ok(user.sources.some(source=>source.kind==='api' && JSON.parse(source.text).response.status===409));
      assert.ok(user.sources.some(source=>source.kind==='api'));
      assert.ok(user.sources.some(source=>source.kind==='document'));
      return answer('已到查询额度收尾边界。已取得部分资料，其余 Unknown。'+user.sources[0].citation);
    }]);
  let request=0;
  h.holdHttp=res=>{
    request++;
    res.writeHead(request===2?409:200,{'content-type':'application/json'});
    res.end(JSON.stringify(request<3?{state:request===1?'available':'version_conflict',version:'fixture-v1',count:98765432}:fixture));
  };
  await h.agent.ask('原问题对象');
  const turn=await h.agent.ask('继续查这个对象');assert.deepEqual(h.errors,[]);assert.equal(turn.status,'completed',turn.error);
});

test('显式技能仍保留 20 次硬限，不额外启动普通问答收尾',async t=>{
  const h=await setup(t,Array.from({length:21},(_,i)=>call('execute',{code:'async () => 1'},`limit-${i}`)),{skillCommands:true});
  const turn=await h.agent.ask('/skill:bgp-event-report 人工循环');
  assert.equal(turn.status,'failed');assert.match(turn.error,/工具调用上限/);assert.equal(turn.finalization,undefined);
  assert.equal(h.requests.length,21);assert.equal(turn.events.filter(e=>e.type==='tool_result').length,20);assert.deepEqual(h.errors,[]);
});

test('SDK 显式技能的未知工具和非法参数尝试也受 20 次硬限约束',async t=>{
  for(const [name,args] of [['nonexistent',{}],['execute',{wrong:1}]]){
    const h=await setup(t,Array.from({length:21},(_,i)=>call(name,args,`invalid-${i}`)),{skillCommands:true});
    const turn=await h.agent.ask('/skill:bgp-event-report 人工无效工具循环');
    assert.equal(turn.status,'failed');assert.match(turn.error,/工具调用上限/);
    assert.equal(turn.finalization,undefined);assert.equal(h.requests.length,21);
    assert.equal(turn.events.filter(e=>e.type==='tool_result').length,0);assert.deepEqual(h.errors,[]);
    await h.agent.close();
  }
});

test('模型途中取消后不续调；取消状态保存并恢复',async t=>{
  for(const sdk of [false,true]){
    let started;const ready=new Promise(done=>started=done);
    const h=await setup(t,[{...answer('未完成片段'),wait:true,started}],{sdk});
    const pending=h.agent.ask('等待取消');await ready;h.agent.stop();const turn=await pending;
    assert.equal(turn.status,'cancelled');assert.equal(turn.answer,'');assert.equal(h.requests.length,1);
    assert.ok(!h.events.some(e=>e.type==='answer_final'));
    const file=h.agent.sdk?.sessionFile;await h.agent.close();
    if(sdk){const restored=await setup(t,[answer('新问题')],{historyDir:h.historyDir,resumeFile:file});
      assert.equal(restored.agent.turns[0].status,'cancelled');assert.equal((await restored.agent.ask('继续')).status,'completed');}
  }
});

test('恢复拒绝换批次和损坏尾部',async t=>{
  const h=await setup(t,[answer('人工完成')]);await h.agent.ask('人工问题');const file=h.agent.sdk.sessionFile;await h.agent.close();
  await assert.rejects(()=>createDomeyeAgent({modelConfig:{provider:'deepseek',model:model.id,apiKey:KEY},apiBaseUrl,historyDir:h.historyDir,datasetId:'three-day',sdk:{resumeFile:file}}),/绑定不同/);
  await writeFile(file,(await readFile(file,'utf8'))+'{"unfinished":');
  await assert.rejects(()=>createDomeyeAgent({modelConfig:{provider:'deepseek',model:model.id,apiKey:KEY},apiBaseUrl,historyDir:h.historyDir,sdk:{resumeFile:file}}),/尾部不完整/);
});


test('独立 Node 进程在业务 API 更新后恢复真实 SDK 转录与业务状态',async t=>{
  const h=await setup(t,[read,answer('保存 fixture-v1，数量未知。')]);
  await h.agent.ask('保存后退出');const file=h.agent.sdk.sessionFile,id=h.agent.id;await h.agent.close();
  await legacyContractBinding(file,identity=>{
    identity.apiSpecHash='1'.repeat(64);
    identity.apiSourceSnapshot={...identity.apiSourceSnapshot,source_commit:'fixture-prior-api'};
  });
  const script=`
    import {mock} from 'node:test';
    import * as pi from '@earendil-works/pi-ai';
    import {queryProvider} from './models.mjs';
    globalThis.fetch=()=>{throw new Error('子进程禁止网络');};
    const models=pi.createModels();models.setProvider(queryProvider('deepseek'));
    let context;
    mock.module('@earendil-works/pi-ai',{namedExports:{...pi,createModels:()=>({setProvider(){},getModel:()=>models.getModel('deepseek','deepseek-flash'),
      streamSimple:(model,ctx)=>{context=ctx;const stream=pi.createAssistantMessageEventStream();
        const message={role:'assistant',content:[{type:'text',text:'重开后仍为未知。'}],stopReason:'stop',provider:model.provider,model:model.id,api:model.api,timestamp:Date.now(),usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
        queueMicrotask(()=>stream.push({type:'done',reason:'stop',message}));return stream;}})}});
    mock.module(new URL('./docs.mjs',import.meta.url).href,{namedExports:{createDocs:async()=>async()=>({results:[]})}});
    const {createDomeyeAgent}=await import('./agent.mjs');
    const agent=await createDomeyeAgent({modelConfig:{provider:'deepseek',model:'deepseek-flash',thinkingLevel:'high',apiKey:${JSON.stringify(KEY)}},
      apiBaseUrl:${JSON.stringify(apiBaseUrl)},historyDir:${JSON.stringify(h.historyDir)},sdk:{resumeFile:${JSON.stringify(file)}}});
    const prior=agent.turns,turn=await agent.ask('继续核对');
    console.log(JSON.stringify({id:agent.id,prior:prior.length,status:turn.status,evidence:JSON.stringify(context).includes('fixture-v1')}));await agent.close();`;
  const {stdout}=await promisify(execFile)(process.execPath,['--experimental-test-module-mocks','--input-type=module','-e',script],{cwd:new URL('.',import.meta.url),timeout:15000});
  assert.deepEqual(JSON.parse(stdout.trim()),{id,prior:1,status:'completed',evidence:true});
});

test('SDK 转录按宿主规则脱敏；业务历史保存失败不能继续或冒充可恢复',async t=>{
  const h=await setup(t,[answer(KEY)]);
  const turn=await h.agent.ask('人工凭据回显');assert.equal(turn.status,'completed');
  assert.ok(!(await readFile(h.agent.sdk.sessionFile,'utf8')).includes(KEY));
  const id=h.agent.id,file=h.agent.sdk.sessionFile;await h.agent.close();
  await writeFile(join(h.historyDir,id+'.json'),JSON.stringify({turns:[]}));
  await assert.rejects(()=>createDomeyeAgent({modelConfig:{provider:'deepseek',model:model.id,apiKey:KEY},apiBaseUrl,historyDir:h.historyDir,sdk:{resumeFile:file}}),/未共同确认/);
});

test('SDK 历史写入故障保留旧记录并停止后续调用',async t=>{
  const h=await setup(t,[answer('首次完成'),{...answer('第二轮'),started:()=>{}}]);
  assert.equal((await h.agent.ask('第一题')).status,'completed');
  const file=h.agent.sdk.sessionFile;
  // 用目录替换本测试自己的转录文件，确定性制造写入故障。
  const before=await readFile(join(h.historyDir,h.agent.id+'.json'),'utf8');
  await rm(file);const {mkdir}=await import('node:fs/promises');await mkdir(file);
  const turn=await h.agent.ask('第二题');assert.equal(turn.status,'failed');assert.equal(turn.answer,'');
  assert.equal(await readFile(join(h.historyDir,h.agent.id+'.json'),'utf8'),before);
  await assert.rejects(()=>h.agent.ask('禁止继续'),/SDK 历史保存失败/);
});


test('工具等待中停止：同一消息余下工具和后续模型调用均不运行',async t=>{
  for(const sdk of [false,true]){
    const h=await setup(t,[{content:[read.content[0],{...call('execute',{code:'async () => 99'},'second').content[0]}],stopReason:'toolUse'}],{sdk});
    let started,response;const ready=new Promise(done=>started=done);
    h.holdHttp=res=>{response=res;started();};
    const pending=h.agent.ask('工具中取消');await ready;h.agent.stop();response.destroy();
    const turn=await pending;delete h.holdHttp;
    assert.equal(turn.status,'cancelled');assert.equal(turn.answer,'');assert.equal(h.requests.length,1);
    assert.deepEqual(trace(turn),['execute']);await h.agent.close();
  }
});

test('高上下文用量不触发隐式摘要；技能斜杠文本不自动展开',async t=>{
  const step=call('execute',{code:'async () => ({value:null,unit:"/24 块"})'});
  step.usage={input:2_000_000,output:1,cacheRead:0,cacheWrite:0,totalTokens:2_000_001,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
  const h=await setup(t,[step,answer('仍保持未知。')]);
  const turn=await h.agent.ask('/skill:bgp-event-report');assert.equal(turn.status,'completed',turn.error);
  assert.equal(h.requests.length,2);assert.deepEqual(h.errors,[]);
  const user=h.requests[0].context.messages.find(m=>m.role==='user');
  assert.equal(user.content[0].text,'/skill:bgp-event-report');
  const raw=await readFile(h.agent.sdk.sessionFile,'utf8');assert.ok(!raw.includes('"type":"compaction"'));
});

test('页面报告设置随 SDK 会话恢复，明确范围优先于模型推断且不保留旧金额字段',async t=>{
  const id=randomUUID(),created=[];
  const reports={create:async(task,options)=>{created.push({task,options});return {id,title:'报告模式夹具',state:'queued'};},get:async()=>({id,title:'报告模式夹具',state:'queued'})};
  const h=await setup(t,[call('report',{action:'create',instructions:'用户要求',mode:'full',asns:['65001']}),answer('任务已开始。')],{reportService:reports});
  const request={action:'create',mode:'full',asns:['43754']};
  const turn=await h.agent.ask('生成一份重点网络报告',{reportRequest:request});assert.equal(turn.status,'completed',turn.error);
  assert.deepEqual(created[0].task.asns,['43754']);assert.equal(created[0].task.maxCostCny,undefined);assert.deepEqual(turn.reportRequest,request);
  const file=h.agent.sdk.sessionFile;await h.agent.close();const restored=await setup(t,[],{historyDir:h.historyDir,resumeFile:file,reportService:reports});
  assert.deepEqual(restored.agent.turns[0].reportRequest,request);
  assert.throws(()=>restored.agent.validateQuestion('修改报告',{reportRequest:{action:'revise',reportId:randomUUID(),maxCostCny:2}}),/生成这份报告的会话/);
});

// 本次只调整文字；旧会话仍须逐项匹配模型、参数、来源和技能全文。
const {gunzipSync}=await import('node:zlib');
const wordingBefore=JSON.parse(gunzipSync(await readFile(new URL('./data/agent-wording-before-20261104-deploy.json.gz',import.meta.url))));
const citationWordingBefore=JSON.parse(gunzipSync(await readFile(new URL('./data/agent-wording-before-20261108-citations.json.gz',import.meta.url))));
const oldWordingSkills={"skills/bgp-event-report/SKILL.md": "88a8f2cddb7160c435fe22d7c4c2bde70b8a029a9c8155b84518a5895264bffa", "skills/bgp-event-report/references/分析与写作方法.md": "f26e4a225773bbc16cbb73cbf16f4bf18a1d80043f29402a442f1c8ce53e388d", "skills/bgp-event-report/references/术语与统计口径.md": "8b35199336e937546cc05c879a18ff6fb1d5736d8a5f40eaac5a1e1b1197fa85"};
async function rewriteWordingBinding(file, mutate) {
  const entries=(await readFile(file,'utf8')).trim().split('\n').map(JSON.parse);
  const binding=entries.findLast(entry=>entry.customType==='domeye_binding');
  mutate(binding.data.identity);
  binding.data.sha256=createHash('sha256').update(JSON.stringify(binding.data.identity)).digest('hex');
  await writeFile(file,entries.map(entry=>JSON.stringify(entry)).join('\n')+'\n');
}
function applyOldWording(identity, row) {
  identity.systemPrompt=wordingBefore.prompts[row.prompt];
  identity.tools=structuredClone(wordingBefore.tools[row.tools]);
  Object.assign(identity,wordingBefore.apis[row.api]);
  for(const item of identity.skills)item.sha256=oldWordingSkills[item.path];
}
test('生产说明改写前的六种会话可恢复，旧问答保留，续聊使用新说明',async t=>{
  for(const datasetId of ['unified','completed-files','three-day'])for(const report of [false,true])await t.test(datasetId+(report?' · 报告':' · 问数'),async t=>{
    const original=await setup(t,[answer('原来保存的回答。')],{datasetId,...(report?{reportService:{}}:{})});
    await original.agent.ask('原问题');const file=original.agent.sdk.sessionFile,id=original.agent.id;
    await original.agent.close();
    const row=wordingBefore.modes[datasetId+(report?':report':':chat')].bindings[0];
    await rewriteWordingBinding(file,identity=>applyOldWording(identity,row));
    const before=await readFile(file,'utf8');
    const resumed=await setup(t,[answer('继续回答。')],{datasetId,historyDir:original.historyDir,resumeFile:file,apiDescription:'接口说明更新不能使已支持的旧提示词恢复失效。',...(report?{reportService:{}}:{})});
    assert.equal(resumed.agent.id,id);assert.equal(resumed.agent.turns[0].answer,'原来保存的回答。');
    assert.ok((await readFile(file,'utf8')).startsWith(before));
    const turn=await resumed.agent.ask('继续');assert.equal(turn.status,'completed',turn.error);
    assert.match(pi.getCurrentSystemPrompt(resumed.requests[0].context.messages),/长句拆开/);
    assert.doesNotMatch(pi.getCurrentSystemPrompt(resumed.requests[0].context.messages),/宿主|控制面|人口|Trust Kernel|合同|准入|投影|回执/);
  });
});
test('中文改写兼容仍拒绝未知提示词或工具参数，原历史不变',async t=>{
  for(const change of ['prompt','tools'])await t.test(change,async t=>{
    const original=await setup(t,[answer('原回答。')]);await original.agent.ask('原问题');
    const file=original.agent.sdk.sessionFile;await original.agent.close();
    const row=wordingBefore.modes['unified:chat'].bindings[0];
    await rewriteWordingBinding(file,identity=>{
      applyOldWording(identity,row);
      if(change==='prompt')identity.systemPrompt+='\n未登记的改动';
      if(change==='tools')identity.tools.find(tool=>tool.name==='execute').parameters.properties.code.maxLength=7;
    });
    const before=await readFile(file,'utf8');
    await assert.rejects(()=>setup(t,[],{historyDir:original.historyDir,resumeFile:file}),/绑定不同/);
    assert.equal(await readFile(file,'utf8'),before);assert.equal(active.requests.length,0);
  });
});

test('引用说明修改前的会话仍可恢复，原回答和完整转录保留',async t=>{
  for(const report of [false,true])await t.test(report?'报告':'问数',async t=>{
    const original=await setup(t,[answer('此前已保存的回答。')],{...(report?{reportService:{}}:{})});
    await original.agent.ask('原问题');const file=original.agent.sdk.sessionFile,id=original.agent.id;
    await original.agent.close();
    const row=citationWordingBefore.modes['unified'+(report?':report':':chat')].bindings[0];
    await rewriteWordingBinding(file,identity=>{
      identity.systemPrompt=citationWordingBefore.prompts[row.prompt];
      identity.tools=structuredClone(citationWordingBefore.tools[row.tools]);
      Object.assign(identity,citationWordingBefore.apis[row.api]);
    });
    const before=await readFile(file,'utf8');
    const resumed=await setup(t,[],{historyDir:original.historyDir,resumeFile:file,...(report?{reportService:{}}:{})});
    assert.equal(resumed.agent.id,id);
    assert.equal(resumed.agent.turns[0].answer,'此前已保存的回答。');
    assert.ok((await readFile(file,'utf8')).startsWith(before));
    assert.equal(resumed.requests.length,0);
  });
});

test('Trend 退役后保留旧会话，续聊只提供当前接口目录',async t=>{
  const prior=JSON.parse(gunzipSync(await readFile(new URL('./data/agent-tools-before-20261114-trend-removal.json.gz',import.meta.url))));
  for(const datasetId of ['unified','completed-files','three-day'])for(const report of [false,true])await t.test(datasetId+(report?' · 报告':' · 问数'),async t=>{
    const options={datasetId,...(report?{reportService:{}}:{})};
    const original=await setup(t,[answer('已保存的历史回答。')],options);
    await original.agent.ask('原问题');const file=original.agent.sdk.sessionFile;
    await original.agent.close();
    const row=prior.modes[datasetId+(report?':report':':chat')].bindings[0];
    await rewriteWordingBinding(file,identity=>{
      identity.systemPrompt=prior.prompts[row.prompt];identity.tools=structuredClone(prior.tools[row.tools]);
      assert.match(identity.tools.find(tool=>tool.name==='search').description,/getCountryOutageTrendProduct/);
    });
    const saved=await readFile(file,'utf8');
    const restored=await setup(t,[answer('按当前目录继续。')],{...options,historyDir:original.historyDir,resumeFile:file});
    assert.equal(restored.agent.turns[0].answer,'已保存的历史回答。');
    assert.ok((await readFile(file,'utf8')).startsWith(saved));
    assert.equal((await restored.agent.ask('继续')).status,'completed');
    const tools=pi.resolveTranscriptTools(restored.requests[0].context.messages,false).requestTools;
    const search=tools.find(tool=>tool.name==='search');
    assert.doesNotMatch(search.description,/getCountryOutageTrendProduct|country-outages.*\/trend/);
    if(datasetId==='unified')assert.match(search.description,/readRouteChanges/);
  });
});

test('持续数据提示要求按本次响应确认范围',async t=>{
 const h=await setup(t,[answer('已核对当前交付。')]);
 assert.equal((await h.agent.ask('数据覆盖到哪里')).status,'completed');
 const prompt=pi.getCurrentSystemPrompt(h.requests[0].context.messages);
 assert.doesNotMatch(prompt,/近期数据固定/);assert.match(prompt,/数据会持续更新/);
});
