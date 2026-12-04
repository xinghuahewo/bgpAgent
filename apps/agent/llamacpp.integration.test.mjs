import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createModels, Type } from '@earendil-works/pi-ai';
import { queryProvider } from './models.mjs';
import { configureModel } from './runtime/model-options.mjs';

// 真实 SDK 序列化与流解码，人工网络返回；不调用内网模型或业务数据。
function sse(deltas, finish = 'stop') {
  const chunk = (delta, finish_reason = null) => ({id:'fixture-local',object:'chat.completion.chunk',
    created:0,model:'qwen3.8-27b',choices:[{index:0,delta,finish_reason}]});
  const usage = {prompt_tokens:120,completion_tokens:24,total_tokens:144};
  return [...deltas.map(delta=>chunk(delta)),chunk({},finish),{...chunk({}),choices:[],usage}]
    .map(value=>`data: ${JSON.stringify(value)}\n\n`).join('')+'data: [DONE]\n\n';
}

test('本地 Qwen 经 Chat Completions 完成工具往返、思考与用量，未知费用不补零',async()=>{
  const models=createModels();models.setProvider(queryProvider('llamacpp'));
  const known=models.getModel('llamacpp','qwen3.8-27b');
  const {model,thinkingLevel}=configureModel(known,{baseUrl:'http://127.0.0.1:18081/v1'});
  const requests=[];
  const options={apiKey:'synthetic-host-key',reasoning:thinkingLevel,maxTokens:32768,maxRetries:0,
    fetch:async(url,init)=>{
      assert.equal(String(url),'http://127.0.0.1:18081/v1/chat/completions');
      assert.equal(new Headers(init.headers).get('authorization'),'Bearer synthetic-host-key');
      const body=JSON.parse(init.body);requests.push(body);
      assert.deepEqual(body.chat_template_kwargs,{enable_thinking:true});
      assert.equal(body.max_tokens,32768);
      assert.deepEqual(body.stream_options,{include_usage:true});
      for(const key of ['store','reasoning_effort','service_tier','max_output_tokens','max_completion_tokens'])assert.equal(body[key],undefined);
      const data=requests.length===1 ? sse([
        {role:'assistant',reasoning_content:'读取人工样本。'},
        {tool_calls:[{index:0,id:'call_local',type:'function',function:{name:'read_sample',arguments:'{'}}]},
        {tool_calls:[{index:0,function:{arguments:'"id":7}'}}]},
      ],'tool_calls') : sse([{role:'assistant',reasoning_content:'核对工具结果。'},{content:'人工样本为 37 个。'}]);
      return new Response(data,{headers:{'content-type':'text/event-stream'}});
    }};
  const context={systemPrompt:'人工测试',messages:[{role:'user',content:'读取样本',timestamp:0}],
    tools:[{name:'read_sample',description:'人工样本',parameters:Type.Object({id:Type.Number()})}]};
  const first=await models.streamSimple(model,context,options).result();
  assert.equal(first.stopReason,'toolUse');
  const call=first.content.find(part=>part.type==='toolCall');
  assert.deepEqual(call.arguments,{id:7});
  assert.equal(first.content.find(part=>part.type==='thinking').thinking,'读取人工样本。');
  context.messages.push(first,{role:'toolResult',toolCallId:call.id,toolName:call.name,
    content:[{type:'text',text:'{"count":37}'}],isError:false,timestamp:1});
  const answer=await models.streamSimple(model,context,options).result();
  assert.equal(answer.stopReason,'stop');
  assert.equal(answer.content.find(part=>part.type==='text').text,'人工样本为 37 个。');
  assert.equal(requests[1].messages.find(message=>message.role==='tool').tool_call_id,call.id);
  assert.equal(answer.usage.input,120);assert.equal(answer.usage.output,24);
  assert.ok(Number.isNaN(answer.usage.cost.total));
  assert.equal(JSON.parse(JSON.stringify(answer)).usage.cost.total,null);
  assert.equal(model.contextWindow,131072);assert.equal(known.baseUrl,'http://127.0.0.1:8081/v1');
});

test('本地 Qwen 的输出截断与停止保持失败边界，不自动重试',async()=>{
  const models=createModels();models.setProvider(queryProvider('llamacpp'));
  const model=models.getModel('llamacpp','qwen3.8-27b');
  let requests=0;
  const options={apiKey:'synthetic-host-key',reasoning:'high',maxTokens:32,maxRetries:0,
    fetch:async()=>{requests++;return new Response(sse([{reasoning_content:'尚未完成'}],'length'),{headers:{'content-type':'text/event-stream'}});}};
  const context={messages:[{role:'user',content:'人工测试',timestamp:0}]};
  assert.equal((await models.streamSimple(model,context,options).result()).stopReason,'length');
  assert.equal(requests,1);
  const controller=new AbortController();
  const cancelled=await models.streamSimple(model,context,{...options,signal:controller.signal,
    fetch:async()=>{requests++;controller.abort();throw new DOMException('人工停止','AbortError');}}).result();
  assert.equal(cancelled.stopReason,'aborted');
  assert.equal(requests,2);
});
