import { readFile, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import * as pi from '@earendil-works/pi-ai';
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek';
import { zaiProvider } from '@earendil-works/pi-ai/providers/zai';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { configuredThinkingLevel } from './runtime/model-options.mjs';

const catalog = [
  {id:'deepseek-v4-pro',label:'DeepSeek V4 Pro',provider:'deepseek',model:'deepseek-v4-pro'},
  {id:'deepseek-flash',label:'DeepSeek V4.1 Flash',provider:'deepseek',model:'deepseek-flash'},
  {id:'glm-5.3-flashx',label:'GLM-5.3-FlashX',provider:'zai',model:'glm-5.3-flashx'},
  {id:'qwen3.8-27b',label:'Qwen3.8-27B（本地）',provider:'llamacpp',model:'qwen3.8-27b'},
];
const endpoints = {deepseek:'https://api.deepseek.com',zai:'https://open.bigmodel.cn/api/v1'};
const previousGlmEndpoint = 'https://open.bigmodel.cn/api/paas/v4';
export const DEFAULT_MODEL_ID = 'deepseek-flash';
const previousDefaultModel = 'deepseek-v4-pro';

// 内网模型只接受服务程序显式绑定；不放宽现有云提供方的官方入口限制。
function localModelUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('本地模型须显式配置内网 HTTP(S) /v1 入口。'); }
  const octets = url.hostname.split('.').map(Number);
  const privateV4 = isIP(url.hostname)===4 && (octets[0]===10 || octets[0]===127 ||
    (octets[0]===192 && octets[1]===168) || (octets[0]===172 && octets[1]>=16 && octets[1]<=31));
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      !['/v1','/v1/'].includes(url.pathname) || !(privateV4 || ['localhost','[::1]'].includes(url.hostname))) {
    throw new Error('本地模型入口须为回环或私有 IPv4 地址的 HTTP(S) /v1，不能带凭据、查询或片段。');
  }
  return url.href.replace(/\/$/,'');
}

export function publicModel(config) {
  if (!config || typeof config.provider!=='string' || typeof config.model!=='string') return null;
  const known = catalog.find(item=>item.provider===config.provider && item.model===config.model);
  return known ? {...known} : {id:config.model,label:config.model,provider:config.provider,model:config.model};
}

// 只接受服务程序登记；页面只传模型 ID，不能注入地址、凭据或请求档位。
export function modelRegistry(config) {
  const entries = config?.models ?? (config ? [config] : []);
  if (!Array.isArray(entries) || !entries.length) throw new Error('须提供非空模型登记。');
  const models = entries.map(entry=>{
    const known = catalog.find(item=>item.model===entry?.model && item.provider===entry?.provider);
    if (!known || typeof entry.apiKey!=='string' || !entry.apiKey.trim()) throw new Error('模型登记须使用支持的提供方、模型和非空 apiKey。');
    if (known.provider==='llamacpp') {
      const thinkingLevel = configuredThinkingLevel(entry);
      if (thinkingLevel!=='high') throw new Error('本地 Qwen 试用仅登记 high（开启思考），尚未验证其他档位。');
      return Object.freeze({provider:known.provider,model:known.model,apiKey:entry.apiKey,
        baseUrl:localModelUrl(entry.baseUrl),thinkingLevel});
    }
    // 旧服务程序配置中的智谱官方地址只迁移传输入口；不接受任意代理地址。
    const configuredUrl = (entry.baseUrl ?? endpoints[known.provider]).replace(/\/$/,'');
    const baseUrl = known.provider==='zai' && configuredUrl===previousGlmEndpoint ? endpoints.zai : configuredUrl;
    if (baseUrl!==endpoints[known.provider]) throw new Error('模型地址须为该提供方的官方 API 入口。');
    return Object.freeze({provider:known.provider,model:known.model,apiKey:entry.apiKey,baseUrl,
      thinkingLevel:configuredThinkingLevel(entry)});
  });
  if (new Set(models.map(item=>item.model)).size!==models.length) throw new Error('模型登记不能重复。');
  const previous=models.find(item=>item.model===previousDefaultModel);
  if(previous && !models.some(item=>item.model===DEFAULT_MODEL_ID)) {
    models.push(Object.freeze({...previous,model:DEFAULT_MODEL_ID,thinkingLevel:'high'}));
  }
  const configuredDefault=config.models ? config.defaultModel??DEFAULT_MODEL_ID : config.model;
  const defaultModel=configuredDefault===previousDefaultModel ? DEFAULT_MODEL_ID : configuredDefault;
  if (!models.some(item=>item.model===defaultModel)) throw new Error('默认模型须为已配置的模型。');
  return Object.freeze({defaultModel,models:Object.freeze(models)});
}

export function selectModel(registry, id = registry.defaultModel) {
  if(id===previousDefaultModel)throw new Error('V4 Pro 已移除，请选择 DeepSeek V4.1 Flash。');
  const model = registry.models.find(item=>item.model===id);
  if (!model) throw new Error('请选择已配置的模型。');
  return model;
}

// 旧会话先按原模型恢复 SDK 记录，再切换到 Flash；历史轮次仍保留原模型身份。
export function restoreModelConfig(registry, id) {
  if(id!==previousDefaultModel)return selectModel(registry,id);
  const config=registry.models.find(item=>item.model===id)??selectModel(registry,DEFAULT_MODEL_ID);
  return Object.freeze({...config,model:id});
}

// 摘要固定使用 Flash high；优先复用其登记凭据，也可复用同一官方入口的 DeepSeek 凭据。
export function selectSummaryModel(registry) {
  const config=registry.models.find(item=>item.provider==='deepseek'&&item.model==='deepseek-flash')
    ?? registry.models.find(item=>item.provider==='deepseek');
  return config?Object.freeze({...config,provider:'deepseek',model:'deepseek-flash',thinkingLevel:'high'}):null;
}

export function listModels(registry) {
  return catalog.filter(item=>item.id!==previousDefaultModel).map(item=>({...item,available:registry.models.some(config=>config.model===item.id)}));
}

export async function loadModelRegistry(path) {
  if (!path) throw new Error('请通过 DOMEYE_MODEL_CONFIG 指定服务程序的独立模型配置。');
  const info = await stat(path);
  if (!info.isFile() || (info.mode & 0o077)) throw new Error('模型配置须为仅当前用户可读写的独立普通文件。');
  return modelRegistry(JSON.parse(await readFile(path,'utf8')));
}

// CLI 与既有隔离验证保留单模型入口；省略 ID 时选择服务程序默认值。
export async function loadModelConfig(path, id) {
  return selectModel(await loadModelRegistry(path), id);
}

export function queryProvider(provider) {
  if (provider==='llamacpp') {
    return pi.createProvider({id:provider,name:'本地 llama.cpp',baseUrl:'http://127.0.0.1:8081/v1',
      auth:{apiKey:pi.envApiKeyAuth('服务程序本地模型凭据',[])},
      api:openAICompletionsApi(),models:[{
        id:'qwen3.8-27b',name:'Qwen3.8-27B（本地）',api:'openai-completions',provider,
        baseUrl:'http://127.0.0.1:8081/v1',reasoning:true,input:['text'],contextWindow:131072,maxTokens:32768,
        // 自托管成本未登记；保留未知，不将算力成本记成免费。
        cost:{input:NaN,output:NaN,cacheRead:NaN,cacheWrite:NaN},
        compat:{supportsStore:false,supportsDeveloperRole:false,supportsReasoningEffort:false,
          supportsUsageInStreaming:true,maxTokensField:'max_tokens',supportsStrictMode:false,
          thinkingFormat:'chat-template',chatTemplateKwargs:{enable_thinking:{$var:'thinking.enabled'}}},
      }]});
  }
  if (!['deepseek','zai'].includes(provider)) throw new Error('未登记的模型提供方。');
  const adapter = provider==='deepseek' ? deepseekProvider() : zaiProvider();
  const models = [...adapter.getModels()];
  if (provider==='zai') {
    const flash = models.find(model=>model.id==='glm-5.3-flash');
    if (!flash) throw new Error('锁定 SDK 缺少 GLM 传输适配。');
    // FlashX 复用 Flash 的文本/工具协议，不借用其费率。SDK 只接受 number；
    // 未登记的费用用 NaN 传播未知，JSON 历史中为 null，不能记成免费或实际账单。
    const cost = {input:NaN,output:NaN,cacheRead:NaN,cacheWrite:NaN};
    models.push({...flash,id:'glm-5.3-flashx',name:'GLM-5.3-FlashX',cost});
  }
  // 复用锁定 SDK 的 Responses 编解码；不新增历史转换或服务端会话状态。
  const responses = openAIResponsesApi();
  const responseModels = models.map(model=>({...model,api:'openai-responses',baseUrl:endpoints[provider],
    ...(provider==='zai' ? {thinkingLevelMap:{...model.thinkingLevelMap,low:'high'}} : {}),
    compat:{supportsDeveloperRole:false,supportsMidConvoSystemMessages:provider==='deepseek',
      supportsStrictMode:false,supportsLongCacheRetention:false,sessionAffinityFormat:'openai-nosession'}}));
  const optionsFor = options=>({...options,onPayload:async(payload,model)=>{
    // 两家仅使用公开支持的请求字段；原有预算钩子仍检查最终请求。
    delete payload.include;
    delete payload.prompt_cache_retention;
    if(provider==='deepseek')delete payload.prompt_cache_key;
    if(payload.reasoning)delete payload.reasoning.summary;
    return await options?.onPayload?.(payload,model) ?? payload;
  }});
  return {...adapter,baseUrl:endpoints[provider],getModels:()=>responseModels,
    stream:(model,context,options)=>responses.stream(model,context,optionsFor(options)),
    streamSimple:(model,context,options)=>responses.streamSimple(model,context,optionsFor(options))};
}
