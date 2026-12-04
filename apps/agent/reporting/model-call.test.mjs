import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {makeLedger,usageCharge,parseUsage,createModelCaller} from './model-call.mjs';
import {responsesEvents,responsesSse} from '../fixtures/responses.mjs';
import {compactModelContext} from './worker.mjs';
import {TOOLS} from './writer.mjs';

const usage={input_tokens:1000,output_tokens:100};

test('去除 Responses 推理展示副本后，真实 SDK 发出的上下文与原请求逐字段一致',async t=>{
  const jobDir=await mkdtemp(join(tmpdir(),'report-replay-payload-'));t.after(()=>rm(jobDir,{recursive:true,force:true}));
  const modelConfigPath=join(jobDir,'model.json');
  await writeFile(modelConfigPath,JSON.stringify({provider:'deepseek',model:'deepseek-flash',apiKey:'synthetic-report-key'}),{mode:0o600});
  const thinking='合成内部记录。'.repeat(100),signature=JSON.stringify({id:'rs_fixture',type:'reasoning',summary:[{type:'summary_text',text:thinking}]});
  const context={systemPrompt:'固定证据',tools:TOOLS,messages:[{role:'user',content:'合成问题',timestamp:0},
    {role:'assistant',api:'openai-responses',provider:'deepseek',model:'deepseek-flash',stopReason:'toolUse',timestamp:1,
      usage:{input:10,output:10,cacheRead:0,cacheWrite:0,totalTokens:20,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},content:[
      {type:'thinking',thinking,thinkingSignature:signature},{type:'toolCall',id:'call_fixture|fc_fixture',name:'read_text',arguments:{path:'input/facts.json'}}]},
    {role:'toolResult',toolCallId:'call_fixture|fc_fixture',toolName:'read_text',content:[{type:'text',text:'完整工具结果'}],isError:false,timestamp:2}]};
  const requests=[];
  const caller=await createModelCaller({jobDir,modelConfigPath},{fetch:async(_url,options)=>{
    requests.push(JSON.parse(options.body));return new Response(responsesSse({usage,text:['合成后续结果']}),{headers:{'content-type':'text/event-stream'}});
  }});
  await caller.call(context);await caller.call(compactModelContext(context).context);
  assert.equal(requests.length,2);assert.deepEqual(requests[1].input,requests[0].input);
  assert.equal(requests[1].input.find(item=>item.type==='reasoning').summary[0].text,thinking);
  assert.equal(requests[1].input.find(item=>item.type==='function_call_output').output,'完整工具结果');
});

test('旧金额字段不再限制请求，长输入仍保留完整输出额度且不访问余额接口',async t=>{
  const jobDir=await mkdtemp(join(tmpdir(),'report-no-budget-'));t.after(()=>rm(jobDir,{recursive:true,force:true}));let paid=0;
  const caller=await createModelCaller({modelConfigPath:'/fixture',jobDir,maxCostCny:0.001},{
    fetch:async url=>{assert.equal(String(url),'https://api.deepseek.com/responses');paid++;return new Response(responsesSse({usage}),{headers:{'content-type':'text/event-stream'}});},
    complete:async(model,context,options)=>{const payload=await options.onPayload({input:context.messages,tools:[]});assert.equal(payload.max_output_tokens,32768);await (await options.fetch('https://api.deepseek.com/responses',{body:JSON.stringify(payload)})).text();return {stopReason:'toolUse',content:[]};}
  });
  await caller.call({messages:[{role:'user',content:'合成输入'.repeat(7000)}]});
  assert.equal(paid,1);assert.equal(caller.ledger.calls,1);
});

test('缓存拆分缺失保守按未命中收费；未知不是零',()=>{
  assert.equal(usageCharge({prompt_tokens:1000,completion_tokens:100}),0.0028);
  assert.equal(usageCharge({prompt_tokens:1000,prompt_cache_hit_tokens:800,prompt_cache_miss_tokens:200,completion_tokens:100}),0.001232);
  assert.equal(usageCharge({prompt_tokens:-1,completion_tokens:0}),null);
  assert.equal(usageCharge(usage),0.0028);
  assert.equal(usageCharge({...usage,input_tokens_details:{cached_tokens:800}}),0.001232);
  for(const cached_tokens of [-1,1001,'800'])assert.equal(usageCharge({...usage,input_tokens_details:{cached_tokens}}),0.0028);
  for(const invalid of [null,{}, {input_tokens:1000},{input_tokens:-1,output_tokens:0}])assert.equal(usageCharge(invalid),null);
  assert.deepEqual(makeLedger(),{currency:'CNY',usagePeakCny:0,calls:0,unknownCalls:[],uncertain:false});
});

test('只从 Responses 终止事件结算用量，未结束的占位零值保持未知',()=>{
  const created='data: '+JSON.stringify({type:'response.created',response:{usage:{input_tokens:0,output_tokens:0}}})+'\n\n';
  assert.equal(parseUsage([{body:created}]),null);
  for(const status of ['completed','incomplete','failed']){
    assert.deepEqual(parseUsage([{body:created+responsesSse({status,usage})}]),usage);
    assert.deepEqual(parseUsage([{body:JSON.stringify(responsesEvents({status,usage}).at(-1))}]),usage);
  }
  assert.equal(parseUsage([{body:'data: {broken\n\n'+responsesSse()}]),null);
});

async function fixture(t,{missingUsage=false,error=false,duplicate=false,maxCalls=32}={}) {
  const jobDir=await mkdtemp(join(tmpdir(),'report-model-'));t.after(()=>rm(jobDir,{recursive:true,force:true}));
  let paid=0;
  const dependencies={fetch:async(url)=>{
    if(String(url).endsWith('/balance'))return new Response(JSON.stringify({is_available:true,balance_infos:[{currency:'CNY',total_balance:'46.99'}]}),{status:200});
    paid++;if(error)throw new Error('模拟传输中断 fixture-secret');
    return new Response(responsesSse({usage:missingUsage?undefined:usage}),{status:200,headers:{'content-type':'text/event-stream'}});
  },complete:async(model,context,options)=>{
    assert.equal(model.id,'deepseek-flash');assert.equal(options.maxRetries,0);assert.equal(options.reasoning,'high');
    const payload=await options.onPayload({input:context.messages,tools:[],max_output_tokens:32768});
    assert.equal(payload.max_tokens,undefined);assert.ok(payload.max_output_tokens===32768);
    const response=await options.fetch('https://api.deepseek.com/responses',{method:'POST',body:JSON.stringify(payload)});await response.text();
    if(duplicate)await options.fetch('https://api.deepseek.com/responses',{method:'POST',body:JSON.stringify(payload)});
    return {role:'assistant',content:[],stopReason:'stop'};
  }};
  const caller=await createModelCaller({modelConfigPath:'/fixture',jobDir,maxCostCny:2,maxCalls},dependencies);
  return {caller,jobDir,paid:()=>paid};
}

test('实际调用记录提供方用量和请求证据，配置密钥不落日志',async t=>{
  const f=await fixture(t);await f.caller.call({messages:[]});
  assert.equal(f.paid(),1);assert.equal(f.caller.ledger.usagePeakCny,0.0028);assert.equal(f.caller.ledger.uncertain,false);
  const record=await readFile(join(f.jobDir,'private-logs/call-1.json'),'utf8');assert.ok(!record.includes('fixture-secret'));
});

test('次数达到限额不再发送；新旧用量账本都拒绝同一尝试重跑',async t=>{
  const f=await fixture(t,{maxCalls:1});await f.caller.call({messages:[]});
  await assert.rejects(f.caller.call({messages:[]}),{code:'REPORT_CALL_LIMIT'});assert.equal(f.paid(),1);
  for(const name of ['usage.json','budget.json']) {
    const jobDir=await mkdtemp(join(tmpdir(),'report-existing-'));t.after(()=>rm(jobDir,{recursive:true,force:true}));
    await writeFile(join(jobDir,name),'原记录');
    await assert.rejects(createModelCaller({modelConfigPath:'/fixture',jobDir},{complete(){throw new Error('不应调用');}}),/禁止自动重复/);
    assert.equal(await readFile(join(jobDir,name),'utf8'),'原记录');
  }
});

test('已发出请求没有用量时标记未知且拒绝下一笔',async t=>{
  const f=await fixture(t,{missingUsage:true});await assert.rejects(f.caller.call({messages:[]}),/用量记录不完整/);
  assert.equal(f.caller.ledger.unknownCalls.length,1);assert.equal(f.caller.ledger.uncertain,true);
  await assert.rejects(f.caller.call({messages:[]}),/用量记录不完整/);assert.equal(f.paid(),1);
  const disk=JSON.parse(await readFile(join(f.jobDir,'usage.json')));assert.equal(disk.unknownCalls.length,1);
});

test('传输失败记录未知用量，原始失败脱敏保存',async t=>{
  const f=await fixture(t,{error:true});await assert.rejects(f.caller.call({messages:[]}),{code:'REPORT_MODEL_FAILED'});
  assert.equal(f.paid(),1);assert.equal(f.caller.ledger.unknownCalls.length,1);
  assert.ok(!(await readFile(join(f.jobDir,'private-logs/call-1.json'),'utf8')).includes('fixture-secret'));
});

test('真实 SDK 的 HTTP 拒绝优先保留明确原因，402 不被未知用量掩盖，也不重试',async t=>{
  for(const status of [402,429]){
    const jobDir=await mkdtemp(join(tmpdir(),'report-http-rejection-'));t.after(()=>rm(jobDir,{recursive:true,force:true}));const modelConfigPath=join(jobDir,'model.json');
    await writeFile(modelConfigPath,JSON.stringify({provider:'deepseek',model:'deepseek-flash',apiKey:'synthetic-rejection-key'}),{mode:0o600});let calls=0;
    const caller=await createModelCaller({jobDir,modelConfigPath},{fetch:async()=>{calls++;return new Response(JSON.stringify({error:{message:status===402?'Insufficient Balance':'Rate limit exceeded',type:'invalid_request_error'}}),{status,headers:{'content-type':'application/json'}});}});
    await assert.rejects(caller.call({messages:[]}),{code:status===402?'REPORT_MODEL_PAYMENT_REQUIRED':'REPORT_MODEL_FAILED'});
    assert.equal(calls,1);assert.equal(caller.ledger.uncertain,true);assert.deepEqual(caller.ledger.unknownCalls,[1]);
    await assert.rejects(caller.call({messages:[]}),{code:'REPORT_USAGE_UNKNOWN'});assert.equal(calls,1);
  }
});

test('SDK 即便意外再次发出也被单次 dispatch 保护拦截',async t=>{
  const f=await fixture(t,{duplicate:true});await assert.rejects(f.caller.call({messages:[]}),/模型请求失败/);assert.equal(f.paid(),1);
});

test('报告经过真实 SDK 使用 Flash high，不随聊天档位变化，固定输出上限并结算缓存用量',async t=>{
  // 使用本测试私有配置与合成网络，核对提供方包装没有丢掉报告输出限制。
  const jobDir=await mkdtemp(join(tmpdir(),'report-responses-'));t.after(()=>rm(jobDir,{recursive:true,force:true}));
  const modelConfigPath=join(jobDir,'models.json');
  await writeFile(modelConfigPath,JSON.stringify({provider:'deepseek',model:'deepseek-flash',apiKey:'synthetic-report-key',thinkingLevel:'low'}),{mode:0o600});
  const requests=[];
  const caller=await createModelCaller({modelConfigPath,jobDir,maxCostCny:0.4},{fetch:async(url,options)=>{
    if(String(url).endsWith('/balance'))return new Response(JSON.stringify({is_available:true,balance_infos:[{currency:'CNY',total_balance:'46.99'}]}));
    assert.equal(String(url),'https://api.deepseek.com/responses');
    const body=JSON.parse(options.body);requests.push(body);
    assert.equal(body.model,'deepseek-flash');
    assert.deepEqual(body.reasoning,{effort:'high'});assert.equal(body.store,false);
    assert.equal(body.max_tokens,undefined);assert.equal(body.include,undefined);assert.equal(body.messages,undefined);
    assert.ok(body.max_output_tokens===32768);
    return new Response(responsesSse({usage:{...usage,input_tokens_details:{cached_tokens:800}},text:['人工报告正文']}),{headers:{'content-type':'text/event-stream'}});
  }});
  const message=await caller.call({systemPrompt:'固定人工任务',messages:[{role:'user',content:'人工报告',timestamp:0}]});
  assert.equal(message.stopReason,'stop');assert.equal(message.content[0].text,'人工报告正文');assert.equal(requests.length,1);
  assert.equal(caller.ledger.usagePeakCny,0.001232);assert.equal(caller.ledger.uncertain,false);
  const evidence=JSON.parse(await readFile(join(jobDir,'private-logs/call-1.json'),'utf8'));
  assert.equal(evidence.maxOutputTokens,requests[0].max_output_tokens);assert.equal(evidence.request.url,'https://api.deepseek.com/responses');
});
