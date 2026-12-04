import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,chmod,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {modelRegistry,listModels,selectModel,restoreModelConfig,loadModelRegistry,loadModelConfig} from './models.mjs';

const pro={provider:'deepseek',model:'deepseek-v4-pro',apiKey:'synthetic-ds-key'};
const flash={...pro,model:'deepseek-flash'};
const glm={provider:'zai',model:'glm-5.3-flashx',apiKey:'synthetic-glm-key'};

test('默认使用 Flash；旧 Pro 凭据兼容迁移，公开目录不再提供 Pro',()=>{
  const registry=modelRegistry({defaultModel:pro.model,models:[pro,flash,glm]});
  assert.equal(selectModel(registry).model,flash.model);
  assert.equal(selectModel(modelRegistry({models:[flash,glm]})).model,flash.model);
  assert.throws(()=>selectModel(registry,pro.model),/已移除/);
  assert.equal(selectModel(registry,glm.model).baseUrl,'https://open.bigmodel.cn/api/v1');
  const migrated=modelRegistry({...glm,baseUrl:'https://open.bigmodel.cn/api/paas/v4/'});
  assert.equal(selectModel(migrated).baseUrl,'https://open.bigmodel.cn/api/v1');
  assert.equal(selectModel(registry,flash.model).thinkingLevel,'high');
  assert.deepEqual(listModels(registry).map(item=>[item.id,item.available]),[
    ['deepseek-flash',true],['glm-5.3-flashx',true],['qwen3.8-27b',false],
  ]);
  const publicJson=JSON.stringify(listModels(registry));
  for(const secret of [pro.apiKey,glm.apiKey,'baseUrl','thinkingLevel'])assert.ok(!publicJson.includes(secret));
  const legacy=modelRegistry({...pro,thinkingLevel:'low'});
  assert.equal(selectModel(legacy).model,flash.model);
  assert.equal(selectModel(legacy).thinkingLevel,'high');
  assert.equal(selectModel(legacy).apiKey,pro.apiKey);
  assert.equal(restoreModelConfig(legacy,pro.model).thinkingLevel,'low');
  assert.equal(restoreModelConfig(modelRegistry(flash),pro.model).model,pro.model);
  assert.equal(listModels(legacy).filter(item=>item.available).length,1);
  for(const id of [null,'glm-5.3-flashx','unknown',{},''])assert.throws(()=>selectModel(legacy,id));
});

test('本地 Qwen 只由宿主绑定内网入口，默认模型与公开凭据边界保持独立',()=>{
  const qwen={provider:'llamacpp',model:'qwen3.8-27b',apiKey:'synthetic-local-key',baseUrl:'http://10.99.8.28:8081/v1/'};
  const registry=modelRegistry({defaultModel:pro.model,models:[pro,qwen]});
  assert.equal(selectModel(registry).model,flash.model);
  assert.equal(selectModel(registry,qwen.model).baseUrl,'http://10.99.8.28:8081/v1');
  assert.equal(selectModel(registry,qwen.model).thinkingLevel,'high');
  assert.equal(listModels(registry).at(-1).available,true);
  for(const secret of [qwen.apiKey,'10.99.8.28','baseUrl','thinkingLevel'])assert.ok(!JSON.stringify(listModels(registry)).includes(secret));
  for(const baseUrl of ['http://127.0.0.1:18081/v1','http://localhost:8081/v1','http://[::1]:8081/v1','https://192.168.1.2/v1','http://172.16.1.2/v1']) {
    assert.equal(selectModel(modelRegistry({...qwen,baseUrl})).baseUrl,baseUrl);
  }
  for(const baseUrl of [undefined,'','file:///v1','http://8.8.8.8/v1','https://example.com/v1',
    'http://10.99.8.28.evil.test/v1','http://key@10.99.8.28/v1','http://10.99.8.28/v1?key=x',
    'http://10.99.8.28/v1#x','http://10.99.8.28/','http://172.32.0.1/v1']) {
    assert.throws(()=>modelRegistry({...qwen,baseUrl}),/本地模型/);
  }
  assert.throws(()=>modelRegistry({...qwen,thinkingLevel:'low'}),/仅登记 high/);
  assert.throws(()=>modelRegistry({...qwen,provider:'deepseek'}));
});

test('拒绝未配置默认值、重复登记、伪造提供方、非官方入口及未知档位',()=>{
  for(const config of [null,{models:[]},
    {models:[pro],defaultModel:glm.model},{models:[pro,pro],defaultModel:pro.model},
    {...glm,provider:'deepseek'},{...pro,apiKey:''},{...pro,model:'ds-4.1-pro'},
    {...pro,baseUrl:'https://api.deepseek.com/other'},
    {...glm,baseUrl:'https://open.bigmodel.cn.evil.test/api/v1'},
    {...glm,baseUrl:'https://secret@open.bigmodel.cn/api/v1'},
    {...glm,baseUrl:'https://open.bigmodel.cn/api/coding/paas/v4'},
    {...pro,thinkingLevel:'fast'},
  ])assert.throws(()=>modelRegistry(config));
});

test('宿主文件权限与 CLI 选择；没有凭据的模型不会回退到默认模型',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'domeye-models-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'models.json');
  await writeFile(path,JSON.stringify({defaultModel:pro.model,models:[pro,glm]}),{mode:0o600});
  assert.equal((await loadModelRegistry(path)).models.length,3);
  assert.equal((await loadModelConfig(path,glm.model)).provider,'zai');
  assert.equal((await loadModelConfig(path)).model,flash.model);
  assert.equal((await loadModelConfig(path,flash.model)).apiKey,pro.apiKey);
  await assert.rejects(loadModelConfig(path,pro.model),/已移除/);
  await assert.rejects(loadModelConfig(path,'qwen3.8-27b'),/请选择已配置/);
  await chmod(path,0o644);await assert.rejects(loadModelRegistry(path),/仅当前用户/);
});
