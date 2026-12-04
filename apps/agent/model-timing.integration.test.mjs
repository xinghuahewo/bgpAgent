import {test, mock, after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {Type} from 'typebox';
import {responsesEvents,responsesSse} from './fixtures/responses.mjs';
import {publicFailureReason} from './runtime/turn-failure.mjs';

// 使用真实 Agent、真实 Pi/DeepSeek/OpenAI SDK；只替换网络与业务工具。
const app = process.env.TIMING_TEST_APP ? pathToFileURL(process.env.TIMING_TEST_APP + '/') : new URL('./', import.meta.url);
const PRIVATE = '人工推理仅保存在宿主';
const KEY = 'synthetic-timing-key';
const originalFetch = globalThis.fetch;
const replacement = mock.module(new URL('tools.mjs', app).href, {namedExports:{createTools:async()=>({
  tools:[{name:'execute',label:'回放',description:'固定测试工具',parameters:Type.Object({code:Type.String()}),
    execute:async()=>({content:[{type:'text',text:'{"count":17}'}],details:{count:17}})}],close:async()=>{}
})}});
after(()=>{globalThis.fetch=originalFetch;replacement.restore();});
const {createDomeyeAgent}=await import(new URL('agent.mjs',app));
const {modelRegistry,selectModel}=await import(new URL('models.mjs',app));
const usage={input_tokens:40,input_tokens_details:{cached_tokens:24},output_tokens:12,
  output_tokens_details:{reasoning_tokens:8},total_tokens:52};
function fixtureResponse(round,signal,reasoningFormat='text'){
  const events=responsesEvents({round,usage,reasoningFormat,reasoning:round===1?[PRIVATE,'。']:[PRIVATE],
    ...(round===1?{call:{name:'execute',arguments:['{"code":','"fixture"}']}}:{text:['公开正文','：17。']})});
  const chunks=[': keep-alive\n\n',...events.map(event=>'event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n')];
  let i=0;
  return new Response(new ReadableStream({async pull(controller){
    await new Promise(resolve=>setTimeout(resolve,2));
    if(signal?.aborted){controller.error(new DOMException('Aborted','AbortError'));return;}
    if(i<chunks.length)controller.enqueue(new TextEncoder().encode(chunks[i++]));else controller.close();
  }}),{headers:{'content-type':'text/event-stream','x-request-id':'fixture-id'}});
}
test('两个可选云模型经过真实 SDK 工具往返，保留推理并记录实际模型，均为标准请求',async t=>{
  for (const [provider,model] of [['deepseek','deepseek-flash'],['zai','glm-5.3-flashx']]) {
    const dir=await mkdtemp(join(tmpdir(),'domeye-provider-'));t.after(()=>rm(dir,{recursive:true,force:true}));
    const requests=[],events=[];
    globalThis.fetch=async(input,init)=>{
      const body=JSON.parse(init.body);requests.push(body);
      assert.equal(String(input),provider==='zai'?'https://open.bigmodel.cn/api/v1/responses':'https://api.deepseek.com/responses');
      assert.equal(body.model,model);assert.deepEqual(body.reasoning,{effort:'high'});assert.equal(body.max_output_tokens,32768);
      assert.equal(body.service_tier,undefined);assert.equal(body.stream,true);
      for(const key of ['messages','reasoning_effort','max_tokens','tool_stream','thinking','previous_response_id','include'])assert.equal(body[key],undefined,key);
      assert.equal(body.store,false);assert.equal(body.input[0].role,'system');
      assert.equal(body.tools[0].type,'function');assert.equal(body.tools[0].name,'execute');
      assert.equal(body.tools[0].function,undefined);assert.equal(body.tools[0].strict,undefined);
      return fixtureResponse(requests.length,init.signal,provider==='zai'?'summary':'text');
    };
    const config=selectModel(modelRegistry({provider,model,apiKey:KEY}));
    const agent=await createDomeyeAgent({modelConfig:config,historyDir:dir,sdk:{},onEvent:event=>events.push(event)});
    try {
      const turn=await agent.ask('人工模型接入验证');assert.equal(turn.status,'completed',turn.error);
      assert.equal(turn.answer,'公开正文：17。');assert.equal(requests.length,2);
      const reasoning=requests[1].input.find(item=>item.type==='reasoning');
      assert.equal((provider==='zai'?reasoning.summary:reasoning.content)[0].text,PRIVATE+'。');
      const call=requests[1].input.find(item=>item.type==='function_call');
      const result=requests[1].input.find(item=>item.type==='function_call_output');
      assert.equal(result.call_id,call.call_id);assert.match(result.output,/17/);
      const saved=JSON.parse(await readFile(join(dir,agent.id+'.json'),'utf8'));
      assert.equal(saved.provider,provider);assert.equal(saved.model,model);assert.equal(saved.model_selection.id,model);
      assert.equal(saved.model_options.thinking_level,'high');
      if(provider==='zai') {
        const message=saved.turns[0].events.find(event=>event.type==='message' && event.value.role==='assistant');
        assert.ok(Object.values(message.value.usage.cost).every(value=>value===null),'FlashX 不使用 Flash 的费率伪造成本');
      }
      assert.equal(saved.turns[0].reasoning.length,2);
      assert.ok(saved.turns[0].reasoning.every(round=>round.state==='recorded' && round.blocks[0].text.startsWith(PRIVATE)));
      assert.ok(!JSON.stringify(events).includes(PRIVATE));assert.ok(!JSON.stringify(saved).includes(KEY));
    } finally {await agent.close();}
  }
});
test('真实 SDK 流：默认保存各轮推理，保持公开事件和模型输入不变',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'domeye-stream-timing-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const requests=[],events=[];
  globalThis.fetch=async(input,init)=>{
    const body=JSON.parse(init.body);requests.push(body);
    assert.equal(body.model,'deepseek-flash');assert.deepEqual(body.reasoning,{effort:'high'});
    assert.equal(body.max_output_tokens,32768);
    return fixtureResponse(requests.length,init.signal);
  };
  const agent=await createDomeyeAgent({modelConfig:{model:'deepseek-flash',thinkingLevel:'high',apiKey:KEY},
    historyDir:dir,onEvent:event=>events.push(event)});t.after(()=>agent.close());
  const turn=await agent.ask('固定问题');
  assert.equal(turn.status,'completed',turn.error);assert.equal(turn.answer,'公开正文：17。');
  assert.equal(turn.timings.models.length,2);assert.equal(requests.length,2);
  const saved=JSON.parse(await readFile(join(dir,agent.id+'.json'),'utf8'));
  for(const value of [turn,events,agent.turns,saved]) assert.equal(JSON.stringify(value).includes(KEY),false);
  assert.equal(JSON.stringify(events).includes(PRIVATE),false);
  if(process.env.TIMING_REQUEST_OUTPUT)await writeFile(process.env.TIMING_REQUEST_OUTPUT,JSON.stringify(requests));
  if(process.env.TIMING_EXPECT_BASELINE==='1')return;
  assert.deepEqual(turn.reasoning,[
    {model_round_id:1,state:'recorded',blocks:[{content_index:0,text:PRIVATE+'。'}]},
    {model_round_id:2,state:'recorded',blocks:[{content_index:0,text:PRIVATE}]},
  ]);
  assert.deepEqual(saved.turns[0].reasoning,turn.reasoning);
  const [first,last]=turn.timings.models;
  assert.ok(first.stream,'缺少分类型流计时，无法区分推理和工具参数阶段');
  assert.deepEqual(first.requests.map(r=>r.status),[200]);assert.equal(last.requests.length,1);
  for(const round of [first,last]){
    assert.equal(round.stream.first_delta_type,'thinking');
    assert.equal(round.first_token_ms,round.stream.kinds.thinking.first_delta_ms);
    assert.ok(round.requests.at(-1).headers_received_ms<=round.first_token_ms);
    assert.ok(round.stream.last_delta_ms<=round.ended_ms);
    assert.equal(round.stream.usage.reasoning,8);assert.equal(round.stream.usage.output,12);
    assert.equal(round.stream.usage.input,16);assert.equal(round.stream.usage.cacheRead,24);
    for(const request of round.requests){
      assert.equal(request.model_round_id,round.id);assert.ok(request.headers_received_ms>=request.started_ms);
      assert.ok(request.request_bytes>0);assert.equal(request.outcome,'response');
      assert.deepEqual(Object.keys(request).sort(),['attempt','headers_received_ms','model_round_id','outcome','request_bytes','started_ms','status'].sort());
    }
  }
  assert.equal(first.stream.kinds.thinking.delta_count,2);
  assert.equal(first.stream.kinds.toolcall.delta_count,2);assert.equal(first.stream.kinds.text.first_delta_ms,null);
  assert.deepEqual(first.stream.phases.map(p=>p.kind),['thinking','toolcall']);
  assert.deepEqual(last.stream.phases.map(p=>p.kind),['thinking','text']);
  assert.equal(last.stream.kinds.text.delta_count,2);assert.ok(last.first_public_text_ms>=last.first_text_ms);
});

test('Responses 达到输出上限、提供方失败或缺少结束事件时不交付成功、不自动重试',async t=>{
  for(const outcome of ['incomplete','failed','disconnected']) {
    const dir=await mkdtemp(join(tmpdir(),'domeye-responses-terminal-'));t.after(()=>rm(dir,{recursive:true,force:true}));
    let calls=0;globalThis.fetch=async()=>{
      calls++;
      const events=responsesEvents({text:['未完成正文'],status:outcome==='disconnected'?'completed':outcome,usage});
      if(outcome==='disconnected')events.pop();
      return new Response(events.map(event=>'data: '+JSON.stringify(event)+'\n\n').join(''),{headers:{'content-type':'text/event-stream'}});
    };
    const agent=await createDomeyeAgent({modelConfig:{model:'deepseek-flash',apiKey:KEY},historyDir:dir});
    try {
      const turn=await agent.ask('合成结束边界');assert.equal(turn.status,'failed');assert.equal(calls,1);
    } finally {await agent.close();}
  }
});

test('Responses 会话继续由本地历史驱动，第二问带原文而不依赖 response_id',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'domeye-responses-followup-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const requests=[];globalThis.fetch=async(_url,init)=>{
    const body=JSON.parse(init.body);requests.push(body);
    return new Response(responsesSse({round:requests.length,text:['记住本会话的合成约束。'],usage}),{headers:{'content-type':'text/event-stream'}});
  };
  const agent=await createDomeyeAgent({modelConfig:{model:'deepseek-flash',apiKey:KEY},historyDir:dir,sdk:{}});
  try {
    assert.equal((await agent.ask('本会话约束是 Unknown')).status,'completed');
    assert.equal((await agent.ask('继续核对')).status,'completed');
    assert.match(JSON.stringify(requests[1].input),/本会话约束是 Unknown/);
    assert.match(JSON.stringify(requests[1].input),/记住本会话的合成约束/);
    assert.ok(requests.every(body=>body.store===false && !body.previous_response_id));
  } finally {await agent.close();}
});

test('摘要固定使用 Flash high 和专用凭据，随后问答保留原模型与档位',async t=>{
  for(const [provider,model,thinkingLevel='high'] of [['deepseek','deepseek-v4-pro'],['deepseek','deepseek-v4-pro','low'],['deepseek','deepseek-flash'],['zai','glm-5.3-flashx']]){
    const dir=await mkdtemp(join(tmpdir(),'domeye-summary-options-'));t.after(()=>rm(dir,{recursive:true,force:true}));
    const requests=[],events=[];
    globalThis.fetch=async(_url,init)=>{
      const body=JSON.parse(init.body);requests.push(body);
      const round=requests.length,summary=round===3||round===4;
      assert.equal(String(_url),summary||provider==='deepseek'?'https://api.deepseek.com/responses':'https://open.bigmodel.cn/api/v1/responses');
      assert.equal(body.model,summary?'deepseek-flash':model);assert.equal(body.service_tier,undefined);
      assert.equal(new Headers(init.headers).get('authorization'),'Bearer '+(summary?'synthetic-summary-key':KEY));
      assert.deepEqual(body.reasoning,{effort:summary?'high':thinkingLevel});
      assert.equal(body.max_output_tokens,round===3?13107:round===4?8192:32768);
      const text=round<=2?'datum '.repeat(10000):summary?'内部交接摘要：synthetic-summary-key，数量 Unknown，保留原来源。':'整理后继续回答。';
      const used=round===2?{...usage,input_tokens:120000,total_tokens:120012}:usage;
      return new Response(responsesSse({round,text:[text],usage:used}),{headers:{'content-type':'text/event-stream'}});
    };
    const agent=await createDomeyeAgent({modelConfig:{provider,model,apiKey:KEY,thinkingLevel},historyDir:dir,
      summaryModelConfig:{provider:'deepseek',model:'deepseek-flash',apiKey:'synthetic-summary-key',thinkingLevel:'high'},
      sdk:{longContext:true},onEvent:event=>events.push(event)});
    try{
      assert.equal((await agent.ask('第一轮固定原文')).status,'completed');
      assert.equal((await agent.ask('第二轮固定原文')).status,'completed');
      const turn=await agent.ask('继续核对');assert.equal(turn.status,'completed',turn.error);
      assert.equal(turn.contextCompacted,true);assert.equal(turn.answer,'整理后继续回答。');assert.equal(requests.length,5);
      assert.deepEqual(turn.timings.models.map(round=>round.phase),['context','context','answer']);
      assert.ok(!JSON.stringify(events).includes('内部交接摘要'));
      const saved=JSON.parse(await readFile(join(dir,agent.id+'.json'),'utf8'));
      assert.equal(saved.model_options.thinking_level,thinkingLevel);
      assert.deepEqual(turn.timings.models.map(round=>round.model),['deepseek-flash','deepseek-flash',model]);
      const raw=await readFile(agent.sdk.sessionFile,'utf8');
      assert.ok(!raw.includes('synthetic-summary-key'));assert.ok(!JSON.stringify(saved).includes('synthetic-summary-key'));
    }finally{await agent.close();}
  }
});

test('没有 DeepSeek 凭据时摘要明确失败，不借用其他提供方或删除历史',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'domeye-summary-unconfigured-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  let calls=0;
  globalThis.fetch=async()=>{
    calls++;
    return new Response(responsesSse({text:['datum '.repeat(10000)],usage:calls===2?{...usage,input_tokens:120000,total_tokens:120012}:usage}),
      {headers:{'content-type':'text/event-stream'}});
  };
  const agent=await createDomeyeAgent({modelConfig:{provider:'zai',model:'glm-5.3-flashx',apiKey:KEY},historyDir:dir,sdk:{longContext:true}});
  try{
    for(const q of ['第一轮','第二轮'])assert.equal((await agent.ask(q)).status,'completed');
    const turn=await agent.ask('继续');assert.equal(turn.status,'failed');assert.equal(turn.summaryModelUnavailable,true);
    assert.match(publicFailureReason(turn),/DeepSeek V4.1 Flash 未配置/);
    assert.equal(calls,2);assert.equal(agent.context.compactions,0);
    assert.equal(agent.turns[0].status,'completed');assert.equal(agent.turns[1].status,'completed');
  }finally{await agent.close();}
});

test('HTTP 429：沿用 SDK 的终止策略，计时不偷偷增加重试',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'domeye-stream-error-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  let calls=0;globalThis.fetch=async()=>{calls++;return new Response('{"error":{"message":"fixture limit"}}',{
    status:429,headers:{'content-type':'application/json','retry-after':'0'}});};
  const agent=await createDomeyeAgent({modelConfig:{model:'deepseek-flash',thinkingLevel:'high',apiKey:KEY},historyDir:dir});
  t.after(()=>agent.close());const turn=await agent.ask('限流测试');
  assert.equal(turn.status,'failed');assert.equal(calls,1);
  if(process.env.TIMING_EXPECT_BASELINE==='1')return;
  const round=turn.timings.models[0];assert.equal(round.requests.length,1);assert.equal(round.requests[0].status,429);
  assert.equal(round.stream.first_delta_type,null);assert.equal(round.stream.usage,null);
  assert.deepEqual(turn.reasoning,[{model_round_id:1,state:'not_returned',blocks:[]}]);
});

test('真实 SDK 的模型连接失败与超时保留安全分类，摘要失败不重试',async t=>{
  for(const summary of [false,true])for(const kind of ['connection','timeout']){
    const dir=await mkdtemp(join(tmpdir(),'domeye-model-network-'));t.after(()=>rm(dir,{recursive:true,force:true}));
    let calls=0;
    globalThis.fetch=async()=>{
      calls++;
      if(summary && calls===1)return new Response(responsesSse({text:['datum '.repeat(20000)],usage:{...usage,input_tokens:120000,total_tokens:120012}}),{headers:{'content-type':'text/event-stream'}});
      if(kind==='timeout')throw new DOMException(KEY,'TimeoutError');
      throw new TypeError('fetch failed '+KEY,{cause:Object.assign(new Error('私有连接信息'),{code:'ECONNRESET'})});
    };
    const agent=await createDomeyeAgent({modelConfig:{model:'deepseek-flash',apiKey:KEY},historyDir:dir,...(summary?{sdk:{longContext:true}}:{})});
    try{
      if(summary)assert.equal((await agent.ask('保存较长的固定原文')).status,'completed');
      const turn=await agent.ask('继续回答');assert.equal(turn.status,'failed');
      assert.equal(calls,summary?2:1);assert.equal(Boolean(turn.contextError),summary);
      const round=turn.timings.models.at(-1);assert.equal(round.phase,summary?'context':'answer');
      assert.equal(round.requests.length,1);assert.equal(round.requests[0].outcome,'network_error');
      assert.equal(round.requests[0].error_kind,kind);assert.equal(round.requests[0].status,null);
      assert.ok(!JSON.stringify(round).includes(KEY));assert.ok(!JSON.stringify(round).includes('私有连接信息'));
    }finally{await agent.close();}
  }
});

test('取消首个响应前的请求：仍然停止，未知阶段保持 null，HTTP 失败只有分类',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'domeye-stream-cancel-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  let entered;const waiting=new Promise(resolve=>entered=resolve);
  globalThis.fetch=async(_input,init)=>{
    entered();return new Promise((_resolve,reject)=>init.signal.addEventListener('abort',()=>reject(new DOMException('fixture abort','AbortError')),{once:true}));
  };
  const agent=await createDomeyeAgent({modelConfig:{model:'deepseek-flash',thinkingLevel:'high',apiKey:KEY},historyDir:dir});
  t.after(()=>agent.close());const pending=agent.ask('取消测试');await waiting;agent.stop();
  const turn=await pending;assert.equal(turn.status,'cancelled');assert.equal(turn.answer,'');
  if(process.env.TIMING_EXPECT_BASELINE==='1')return;
  const round=turn.timings.models[0];assert.ok(round.stream);assert.equal(round.stream.first_delta_type,null);
  assert.equal(round.stream.kinds.thinking.first_delta_ms,null);assert.equal(round.requests[0].headers_received_ms,null);
  assert.equal(round.requests[0].outcome,'aborted');assert.equal(round.requests[0].status,null);
  assert.equal(round.stream.usage,null);
});
