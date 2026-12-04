import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createModels} from '@earendil-works/pi-ai';
import {queryProvider} from '../models.mjs';
import {responsesSse} from '../fixtures/responses.mjs';
import {configureModel,configuredThinkingLevel} from './model-options.mjs';

test('各模型的 low/high 经锁定 Pi 序列化为 Responses 档位；不改变默认、输出额度或全局模型',async()=>{
 for(const [provider,id] of [['deepseek','deepseek-v4-pro'],['deepseek','deepseek-flash'],['zai','glm-5.3-flashx']]){
  const models=createModels();models.setProvider(queryProvider(provider));
  const known=models.getModel(provider,id);
  const original=structuredClone(known);
  for(const requested of [undefined,'high','low']){
    const {model,thinkingLevel}=configureModel(known,{thinkingLevel:requested});
    let payload;
    const stream=models.streamSimple(model,{messages:[{role:'user',content:'人工请求测试',timestamp:0}]},{
      apiKey:'synthetic-key',reasoning:thinkingLevel,maxTokens:32768,maxRetries:0,
      fetch:async(url,options)=>{
        assert.equal(String(url),provider==='zai'?'https://open.bigmodel.cn/api/v1/responses':'https://api.deepseek.com/responses');
        payload=JSON.parse(options.body);
        return new Response(responsesSse(),{headers:{'content-type':'text/event-stream'}});
      }
    });
    assert.equal((await stream.result()).stopReason,'stop');
    // 智谱 Responses 按官方规则把 low 映射为 high；DeepSeek 保留所选档位。
    assert.deepEqual(payload.reasoning,{effort:provider==='zai'?'high':requested ?? 'high'});
    assert.equal(payload.thinking,undefined);
    assert.equal(payload.max_tokens,undefined);
    assert.equal(payload.max_output_tokens,32768);
    assert.equal(payload.store,false);
    assert.equal(payload.service_tier,undefined);
    assert.equal(payload.include,undefined);
    assert.equal(payload.prompt_cache_key,undefined);
    assert.equal(payload.model,id);
    assert.deepEqual(known,original,'会话修正不得修改提供方全局目录');
  }
 }
});

test('未知推理档位明确拒绝，其他已登记模型不套用 Pro 兼容修正',()=>{
  for(const level of ['fast','off','medium',true,3])assert.throws(()=>configuredThinkingLevel({thinkingLevel:level}),/thinkingLevel/);
  const known={id:'synthetic-other',provider:'deepseek',thinkingLevelMap:{low:null,high:'high'}};
  assert.deepEqual(configureModel(known,{}).model.thinkingLevelMap,known.thinkingLevelMap);
});
