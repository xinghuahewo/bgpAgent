import { mock } from 'node:test';
import assert from 'node:assert/strict';
import * as files from 'node:fs/promises';
import * as piAi from '@earendil-works/pi-ai';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
export const raw = JSON.parse(await files.readFile(new URL('./fixtures/comparison-S1.json',import.meta.url),'utf8'));
export const key='synthetic-comparison-key', privateThinking='人工 fixture 推理，不是真实模型推理';
const model={id:'synthetic-model',name:'离线人工模型',provider:'deepseek',api:'deepseek',baseUrl:'https://api.deepseek.com',reasoning:true,input:['text'],contextWindow:100000,maxTokens:8192,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
let active;
export const textOf=m=>typeof m.content==='string'?m.content:(m.content??[]).filter(p=>p.type==='text').map(p=>p.text).join('\n');
export const calls=(code,id='read')=>({content:[{type:'toolCall',id,name:'execute',arguments:{code}}],stopReason:'toolUse'});
export const answer=text=>({content:[{type:'thinking',thinking:privateThinking},{type:'text',text}],stopReason:'stop'});
// 复用已保存的纯合成响应，通过实际工具链读取，网络只允许测试替身和本机聊天 fixture。
export const readFor=(body,version)=>{
 const q=body.query,local=t=>t.slice(0,19).replace('T',' ');
 return 'async()=>domeye.api.compareCountryWindows('+JSON.stringify({country:q.country,
  start_time:local(q.current.start),end_time:local(q.current.end_exclusive),
  reference_start_time:local(q.reference.start),reference_end_time:local(q.reference.end_exclusive),...(version?{version}:{})})+')';
};
export const readCode=readFor(raw);
export const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
function controlledStream(selected,context,options){
 const h=active,index=h.requests.length;h.requests.push({messages:structuredClone(context.messages),maxTokens:options.maxTokens,reasoning:options.reasoning});
 const stream=piAi.createAssistantMessageEventStream();
 queueMicrotask(async()=>{try{
  let step=h.steps[index];assert.ok(step,'未安排的额外模型请求');if(typeof step==='function')step=step(context,h);
  step.started?.resolve();if(step.wait)await step.wait;
  const result={role:'assistant',api:selected.api,provider:selected.provider,model:selected.id,timestamp:Date.now(),content:step.content??[],stopReason:step.stopReason??'stop',
   usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
  h.modelOutputs.push(structuredClone(result));stream.push({type:'start',partial:{...result,content:[]}});
  const deltas=step.deltas??result.content.flatMap((p,contentIndex)=>p.type==='thinking'?[{type:'thinking_delta',contentIndex,delta:p.thinking}]:p.type==='text'?[...p.text].map(delta=>({type:'text_delta',contentIndex,delta})):[]);
  for(const part of deltas){stream.push({...part,partial:result});if(h.delay)await new Promise(r=>setTimeout(r,h.delay));}
  await step.beforeEnd?.();
  if(['error','aborted'].includes(result.stopReason))stream.push({type:'error',reason:result.stopReason,error:result});else stream.push({type:'done',reason:result.stopReason,message:result});
 }catch(error){h.fixtureErrors.push(error.message);stream.push({type:'error',reason:'error',error:{role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),content:[],stopReason:'error',errorMessage:error.message,usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}});}});
 return stream;
}
// 复用原网页 fixture 的服务注入与临时历史；实际 Agent/QuickJS/请求策略/HTTP 服务不替换。
const mocks=[mock.module('@earendil-works/pi-ai',{namedExports:{...piAi,createModels:()=>({setProvider(){},getModel:()=>model,streamSimple:controlledStream})}}),
 mock.module(new URL('./docs.mjs',import.meta.url).href,{namedExports:{createDocs:async()=>async()=>({results:[]})}}),
 mock.module('node:fs/promises',{namedExports:{...files,
  writeFile:async(path,body,options)=>{const h=active;h.saved.push(JSON.parse(body));await h.onWrite?.();await files.writeFile(path,body,options);},
  rename:async(from,to)=>{await active.onRename?.();await files.rename(from,to);await active.onRenamed?.();}}})];
export const {createDomeyeAgent}=await import('./agent.mjs?comparison-fixture');
export const {createChatServer}=await import('./server.mjs?comparison-fixture');
const actualFetch=globalThis.fetch;
export async function setup(steps,options={}){
 const directory=await files.mkdtemp(join(tmpdir(),'domeye-comparison-offline-'));
 const h=active={steps,requests:[],modelOutputs:[],events:[],fixtureErrors:[],reads:[],saved:[],directory,...options};
 globalThis.fetch=async(input,init)=>{
  const url=new URL(input);
  if(url.origin!=='http://127.0.0.1:1'){
   assert.equal(url.origin,h.webOrigin,'禁止真实模型及业务网络');return actualFetch(input,init);
  }
  await h.onRead?.();if(init?.signal?.aborted)throw new Error('fixture 已取消');
  const item=h.http?.(url,h.reads.length)??{status:200,body:h.body??raw};
  h.reads.push({url:String(url),...structuredClone(item)});return new Response(JSON.stringify(item.body),{status:item.status,headers:{'content-type':'application/json'}});
 };
 h.agent=await createDomeyeAgent({modelConfig:{model:model.id,apiKey:key},datasetId:options.datasetId??'three-day',apiBaseUrl:'http://127.0.0.1:1',historyDir:directory,...(options.sdk?{sdk:{}}:{}),onEvent:event=>{h.events.push(structuredClone(event));h.onEvent?.(event);}});
 h.web=async()=>{h.service=await createChatServer({modelConfig:{provider:'deepseek',model:'deepseek-v4-pro',apiKey:key},historyDir:directory,createAgent:async({onEvent})=>{
   h.onEvent=onEvent;
   if(h.sessionCreated)h.agent=await createDomeyeAgent({modelConfig:{model:model.id,apiKey:key},datasetId:options.datasetId??'three-day',apiBaseUrl:'http://127.0.0.1:1',historyDir:directory,...(options.sdk?{sdk:{}}:{}),onEvent:event=>{h.events.push(structuredClone(event));h.onEvent?.(event);}});
   h.sessionCreated=true;return h.agent;
  }});h.webOrigin=await h.service.listen(0);return h.webOrigin;};
 h.post=(path,value)=>fetch(h.webOrigin+path,{method:'POST',headers:{origin:h.webOrigin,'content-type':'application/json'},body:JSON.stringify(value)});
 h.close=async()=>{
  await h.service?.close();await h.agent.close();
  globalThis.fetch=actualFetch;await files.rm(directory,{recursive:true,force:true});
 };
 return h;
}
export const restore=()=>mocks.reverse().forEach(m=>m.restore());
