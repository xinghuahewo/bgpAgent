import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createModels } from '@earendil-works/pi-ai';
import { queryProvider } from '../models.mjs';
import { responsesSse } from '../fixtures/responses.mjs';
import { finalizationContext, CHAT_FINALIZE_TOKENS } from './chat-finalization.mjs';

const source = (id, text, kind='document') => ({id,kind,text,title:'人工来源',version:'fixture-v1',locator:'人工窗口'});
test('收尾只保留完整、有资格且预算容纳的来源，省略数量和缺口明确提供给模型', () => {
  const result=finalizationContext({systemPrompt:'基础系统约束',turn:{question:'继续查',sources:[
    source('S1','有效 API 原文','api'),source('S2','失效 API 原文','api'),
    source('S3','长'.repeat(49000)),source('S4','独立业务定义'),{...source('S5','半截资料'),truncated:true}]},
    previousQuestions:['旧问题'.repeat(1000)],canUseSource:item=>item.id==='S1'});
  assert.deepEqual(result.included,['S1','S4']);assert.deepEqual(result.excluded,['S2','S3','S5']);
  const input=JSON.parse(result.context.messages.at(-1).content);
  assert.equal(input.unavailableSourceCount,3);assert.equal(input.previousQuestions[0].abbreviated,true);
  assert.equal(input.sources[0].version,'fixture-v1');assert.equal(input.sources[0].locator,'人工窗口');
  assert.ok(!JSON.stringify(result.context).includes('失效 API 原文'));
  assert.match(result.context.messages[0].content,/剩余问题用中文说清缺什么、还有什么无法判断/);
});

test('真实 Pi 提供方序列化保留宿主收尾系统约束，工具为空且输出有界，全程人工 fetch',async()=>{
  for(const [provider,id] of [['deepseek','deepseek-flash'],['zai','glm-5.3-flashx']]){
    const models=createModels();models.setProvider(queryProvider(provider));
    const model=models.getModel(provider,id);
    const {context}=finalizationContext({systemPrompt:'基础系统约束必须保留',
      turn:{question:'人工问题',sources:[source('S1','原始来源') ]}});
    let payload,calls=0;
    const stream=models.streamSimple(model,context,{apiKey:'synthetic-key',reasoning:'high',
      maxTokens:CHAT_FINALIZE_TOKENS,maxRetries:0,fetch:async(_url,options)=>{
        calls++;payload=JSON.parse(options.body);
        return new Response(responsesSse(),{headers:{'content-type':'text/event-stream'}});
      }});
    assert.equal((await stream.result()).stopReason,'stop');assert.equal(calls,1);
    assert.match(JSON.stringify(payload),/基础系统约束必须保留/);
    assert.match(JSON.stringify(payload),/只能生成一次最终答复/);
    assert.match(JSON.stringify(payload),/原始来源/);
    assert.equal(payload.tools?.length??0,0);assert.equal(payload.max_output_tokens,8192);
  }
});
