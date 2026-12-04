// 固定作者与输出限制；每次请求记录用量，不读取余额或设置金额限制。
// 已发送但缺少可靠用量时记为未知并停止；所有模型与传输错误均不自动重试。
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { RUN_LIMITS, ReportRunError } from './policy.mjs';

export const PRICE = Object.freeze({ miss:2, hit:0.04, output:8 });
export const MODEL_ID = 'deepseek-flash';
export async function atomicJson(path, value) {
  const temporary=path+'.tmp';
  await writeFile(temporary,JSON.stringify(value,null,2)+'\n',{mode:0o600});
  await rename(temporary,path);
}
export function makeLedger() { return {currency:'CNY',usagePeakCny:0,calls:0,unknownCalls:[],uncertain:false}; }
export function usageCharge(usage) {
  // Responses 用量取原始 input/output 字段；旧账本仍可按原字段读取，缺失保持未知。
  const responses=usage && Object.hasOwn(usage,'input_tokens');
  const input=responses?usage.input_tokens:usage?.prompt_tokens,output=responses?usage.output_tokens:usage?.completion_tokens;
  if (!Number.isInteger(input) || input<0 || !Number.isInteger(output) || output<0) return null;
  const hit=responses?usage.input_tokens_details?.cached_tokens:usage.prompt_cache_hit_tokens;
  const miss=responses?input-hit:usage.prompt_cache_miss_tokens;
  const split=Number.isInteger(hit)&&hit>=0&&Number.isInteger(miss)&&miss>=0&&hit+miss===input;
  return ((split?hit:0)*PRICE.hit+(split?miss:input)*PRICE.miss+output*PRICE.output)/1e6;
}

export function parseUsage(responses) {
  let result=null;
  const collect=parsed=>{
    // Responses 只从终止事件结算，不能把 response.created 的占位用量当成零费用。
    if(['response.completed','response.incomplete','response.failed'].includes(parsed.type))result=parsed.response?.usage??result;
    else if(!parsed.type && parsed.usage)result=parsed.usage;
  };
  for (const response of responses) {
    const body=response.body??'';
    try { collect(JSON.parse(body)); } catch {}
    for (const line of body.split('\n')) {
      if (!line.startsWith('data: ') || line.slice(6)==='[DONE]') continue;
      try { collect(JSON.parse(line.slice(6))); } catch {}
    }
  }
  return result;
}

// dependencies 仅供离线测试注入；worker 的生产入口不接受调用者指定的实现。
export async function createModelCaller({modelConfigPath,jobDir,signal,maxCalls=RUN_LIMITS.maxCalls},dependencies={}) {
  if(!Number.isInteger(maxCalls)||maxCalls<1||maxCalls>RUN_LIMITS.maxCalls)throw new Error('模型请求次数无效。');
  let config,model,registry,thinkingLevel;
  if(dependencies.complete) {
    config={apiKey:'fixture-secret'};model={id:MODEL_ID,provider:'deepseek'};thinkingLevel='high';registry={completeSimple:dependencies.complete};
  } else {
    const [{createModels},{loadModelConfig,queryProvider},{configureModel}]=await Promise.all([
      import('@earendil-works/pi-ai'),import('../models.mjs'),import('../runtime/model-options.mjs')]);
    config={...await loadModelConfig(modelConfigPath,MODEL_ID),thinkingLevel:'high'};registry=createModels();registry.setProvider(queryProvider('deepseek'));
    ({model,thinkingLevel}=configureModel(registry.getModel('deepseek',MODEL_ID),config));
  }
  if(model.id!==MODEL_ID||thinkingLevel!=='high')throw new Error('报告作者须使用 DeepSeek V4.1 Flash / high。');
  const fetchImpl=dependencies.fetch??globalThis.fetch;
  const scrub=value=>JSON.parse(JSON.stringify(value).split(config.apiKey).join('[已隐藏凭据]'));
  const logs=join(jobDir,'private-logs');await mkdir(logs,{recursive:true,mode:0o700});
  // 新账本与历史预算账本都禁止在同一 attempt 重跑，避免重复付费和覆盖原始记录。
  for(const name of ['usage.json','budget.json']) {
    try {await readFile(join(jobDir,name));throw new Error('已有用量账本，禁止自动重复调用旧任务。');}
    catch(error){if(error.code!=='ENOENT')throw error;}
  }
  const ledger=makeLedger(),ledgerPath=join(jobDir,'usage.json');
  const persist=()=>atomicJson(ledgerPath,ledger);await persist();
  return {ledger,async call(context,{timeoutMs=360000}={}) {
    signal?.throwIfAborted();
    if(ledger.uncertain)throw new ReportRunError('REPORT_USAGE_UNKNOWN');
    if(ledger.calls>=maxCalls)throw new ReportRunError('REPORT_CALL_LIMIT');
    const callId=ledger.calls+1,evidence={callId,model:MODEL_ID,thinkingLevel:'high',mode:'standard',startedAt:new Date().toISOString(),responses:[],maxOutputTokens:RUN_LIMITS.maxOutputTokens};
    let dispatched=false,message=null,error=null,payloadReady=false;const pending=[];
    try {
      message=await registry.completeSimple(model,context,{apiKey:config.apiKey,reasoning:'high',maxTokens:RUN_LIMITS.maxOutputTokens,maxRetries:0,
        timeoutMs:Math.min(timeoutMs,360000),signal:AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(Math.min(timeoutMs,360000))]),
        onPayload:payload=>{payload.max_output_tokens=RUN_LIMITS.maxOutputTokens;payloadReady=true;return payload;},
        fetch:async(url,options)=>{
          if(dispatched||!payloadReady)throw new Error('阻止重复请求或未准备的请求。');
          if(String(url)!=='https://api.deepseek.com/responses')throw new Error('阻止非 DeepSeek Responses 请求。');
          signal?.throwIfAborted();
          ledger.calls++;ledger.unknownCalls.push(callId);ledger.uncertain=true;await persist();
          dispatched=true;evidence.request={url:String(url),body:JSON.parse(options.body)};
          await atomicJson(join(logs,`call-${callId}-dispatch.json`),scrub(evidence));
          const response=await fetchImpl(url,{...options,redirect:'error'});
          const item={status:response.status};evidence.responses.push(item);
          pending.push(response.clone().text().then(body=>{item.body=body;}).catch(e=>{item.readError=String(e);}));return response;
        }});
    } catch(caught){error=String(caught);}
    await Promise.allSettled(pending);
    const usage=parseUsage(evidence.responses),charge=usageCharge(usage);
    if(dispatched&&charge!==null) {
      ledger.usagePeakCny+=charge;ledger.unknownCalls=ledger.unknownCalls.filter(id=>id!==callId);ledger.uncertain=ledger.unknownCalls.length>0;
      evidence.providerUsage=usage;evidence.usagePeakCny=charge;
    }
    await persist();evidence.endedAt=new Date().toISOString();evidence.error=error;evidence.message=message;
    await atomicJson(join(logs,`call-${callId}.json`),scrub(evidence));
    signal?.throwIfAborted();
    // HTTP 拒绝和模型/传输失败是已知原因，不能被随后的用量缺失掩盖。
    if(evidence.responses.some(response=>response.status===402))throw new ReportRunError('REPORT_MODEL_PAYMENT_REQUIRED');
    if(error||!message||['error','aborted'].includes(message.stopReason)||evidence.responses.some(response=>response.status>=400))throw new ReportRunError('REPORT_MODEL_FAILED');
    if(ledger.uncertain)throw new ReportRunError('REPORT_USAGE_UNKNOWN');
    return scrub(message);
  }};
}
