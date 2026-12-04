import {test, mock, after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Type} from 'typebox';
import {responsesSse} from './fixtures/responses.mjs';

// 真实 Agent 与 Pi SDK；只替换模型网络与业务工具，核对每轮诊断记录的派生与隔离。
const KEY = 'synthetic-trace-key';
const originalFetch = globalThis.fetch;
const replacement = mock.module(new URL('./tools.mjs', import.meta.url).href, {namedExports:{createTools:async()=>({
  tools:[{name:'execute',label:'回放',description:'固定测试工具',parameters:Type.Object({code:Type.String()}),
    execute:async()=>({content:[{type:'text',text:'{"count":17}'}],details:{count:17}})}],close:async()=>{}
})}});
after(()=>{globalThis.fetch=originalFetch;replacement.restore();});
const {createDomeyeAgent}=await import('./agent.mjs');
const {modelRegistry,selectModel}=await import('./models.mjs');
const usage={input_tokens:40,input_tokens_details:{cached_tokens:24},output_tokens:12,output_tokens_details:{reasoning_tokens:8},total_tokens:52};

test('真实SDK在预算收尾收到400或429时，诊断归为提供方错误且不自动重试', async t => {
  for (const status of [400, 429]) await t.test(String(status), async t => {
    const dir = await mkdtemp(join(tmpdir(), 'domeye-finalization-http-'));
    t.after(() => rm(dir, { recursive:true, force:true }));
    let round = 0;
    globalThis.fetch = async () => {
      round++;
      if (round > 18) return new Response(JSON.stringify({ error:{ message:'离线模拟提供方拒绝', type:'fixture_error' } }), { status, headers:{ 'content-type':'application/json' } });
      return new Response(responsesSse({ round, usage, call:{ name:'execute', arguments:['{"code":"fixture"}'] } }), { headers:{ 'content-type':'text/event-stream' } });
    };
    const traces = [], config = selectModel(modelRegistry({ provider:'deepseek', model:'deepseek-flash', apiKey:KEY }));
    const agent = await createDomeyeAgent({ modelConfig:config, historyDir:dir, sdk:{}, onTrace:record => traces.push(record) });
    t.after(() => agent.close());
    const turn = await agent.ask('固定预算收尾错误测试');
    assert.equal(round, 19);
    assert.equal(turn.status, 'failed');
    assert.equal(turn.finalizationError, true);
    assert.equal(traces.at(-1).failure_kind, 'model_error');
  });
});

test('每轮结束产出一条不含问答原文的诊断记录，且记录失败不影响回答', async t => {
  const dir=await mkdtemp(join(tmpdir(),'domeye-trace-agent-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  let round=0;
  globalThis.fetch=async()=>{
    round++;
    return new Response(responsesSse({round,usage,...(round===1?{call:{name:'execute',arguments:['{"code":"fixture"}']}}:{text:['公开正文：17。']})}),
      {headers:{'content-type':'text/event-stream'}});
  };
  const traces=[];
  const config=selectModel(modelRegistry({provider:'deepseek',model:'deepseek-flash',apiKey:KEY}));
  const agent=await createDomeyeAgent({modelConfig:config,historyDir:dir,sdk:{},onTrace:record=>{traces.push(record);throw new Error('写入失败');}});
  try {
    const turn=await agent.ask('不应进入诊断记录的问题');
    assert.equal(turn.status,'completed',turn.error);
    assert.equal(turn.answer,'公开正文：17。');
    assert.equal(traces.length,1);
    const [record]=traces;
    assert.equal(record.session_id,agent.id);
    assert.equal(record.turn_id,turn.id);
    assert.equal(record.outcome,'completed');
    assert.equal(record.identity.model,'deepseek-flash');
    assert.match(record.identity.system_prompt_sha256,/^[0-9a-f]{64}$/);
    assert.match(record.identity.tools_sha256,/^[0-9a-f]{64}$/);
    assert.deepEqual(record.model_calls.map(call=>call.stop_reason),['toolUse','stop']);
    assert.deepEqual(record.tool_calls.map(call=>[call.name,call.is_error]),[['execute',false]]);
    // SDK 归一化的 input 不含缓存命中部分：每轮 40-24=16，两轮合计 32。
    assert.deepEqual(record.tokens,{input:32,output:24,reasoning:16,cache_read:48});
    const text=JSON.stringify(record);
    assert.ok(!text.includes('不应进入诊断记录的问题'));
    assert.ok(!text.includes('公开正文'));
    assert.ok(!text.includes(KEY));
  } finally {await agent.close();}
});
