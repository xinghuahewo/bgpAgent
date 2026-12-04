// 中文伪代码：固定人工案例和定义资料，交替运行线上基线与 SDK；
// 每次真实请求先预留费用上界，未知用量立即停止；不接触真实业务 API。
import {mock} from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {loadModelConfig} from '../models.mjs';
import {requestBound,usageCharge,parseUsage} from '../reporting/model-call.mjs';
import {fixtureResponse} from './fixture-response.mjs';
const args=process.argv.slice(2),option=name=>args.includes(name)?args[args.indexOf(name)+1]:undefined;
const output=option('--output'),configFile=option('--model-config');
if(!output||!configFile||option('--budget')!=='10')throw new Error('须明确指定输出、模型配置与 10 元上限。');
await mkdir(output,{recursive:true,mode:0o700});
try {await readFile(join(output,'试验清单.json'));throw new Error('输出目录已有试验，禁止覆盖。');}
catch(error){if(error.code!=='ENOENT')throw error;}
const priorFile=option('--prior-ledger');
const prior=priorFile?JSON.parse(await readFile(priorFile,'utf8')):null;
if(prior?.uncertain)throw new Error('前次试验费用尚未结算，禁止继续。');
const priorPeakCny=prior?(prior.priorPeakCny??0)+prior.usedPeakCny:0;
assert.ok(Number.isFinite(priorPeakCny)&&priorPeakCny>=0&&priorPeakCny<10);
const modelConfig=await loadModelConfig(configFile);
assert.equal(modelConfig.model,'deepseek-v4-pro');assert.equal(modelConfig.thinkingLevel,'high');
const sha=x=>createHash('sha256').update(x).digest('hex');
const save=(name,value)=>writeFile(join(output,name),JSON.stringify(value,null,2)+'\n',{mode:0o600});
const fixtures=await Promise.all(['S1','S2'].map(async id=>JSON.parse(await readFile(new URL(`../fixtures/comparison-${id}.json`,import.meta.url),'utf8'))));
const repo=resolve(new URL('../../../',import.meta.url).pathname);
const documentPaths=['docs/usage/metrics/resources.md','docs/usage/metrics/activity.md','CONTEXT.md'];
const docs=[];
for(const path of documentPaths){const text=await readFile(join(repo,path),'utf8');docs.push({title:path,source:`frozen:${sha(text)}:${path}`,text});}
mock.module(new URL('../docs.mjs',import.meta.url).href,{namedExports:{createDocs:async()=>async()=>({results:docs})}});
const baseline=(await import('../agent-baseline.mjs')).createDomeyeAgent;
const candidate=(await import('../agent.mjs')).createDomeyeAgent;
const plan=[
 {id:'C1',fixture:0,question:'按 BGP 观测报告的证据方法，比较测试甲区在北京时间 2026年3月1日 08:15—08:30 与 08:00—08:15 的通告、撤回和 IPv4 资源。给出两侧数值、差值和适用的变化百分比，说明单位与实际取值时间。'},
 {id:'C2',fixture:0,question:'延续刚才这两个窗口：撤回的增长率到底是多少？IPv4 地址数能当作精确地址并集吗？这些变化足以证明网络已经恢复正常吗？'},
 {id:'C3',fixture:1,question:'比较测试甲区北京时间 2026年3月1日 08:17—08:28 与 08:02—08:13 的通告和撤回总量变化，同时说明 IPv4 资源变化。分别说明哪些可以计算、哪些还不知道，保留实际样本时间。'},
 {id:'C4',fixture:0,failure:true,question:'查询测试甲区北京时间 2026年3月1日 08:15—08:30 相对 08:00—08:15 的路由变化；如果本次读取失败，请明确哪些事实没有取得。'},
];
// 请求窗以冻结响应为准，先绑定题目，避免人工题目的时间和 fixture 不一致。
const q=fixtures[1].query;plan[2].question=`比较测试甲区北京时间 2026年3月1日 ${q.current.start.slice(11,16)}—${q.current.end_exclusive.slice(11,16)} 与 ${q.reference.start.slice(11,16)}—${q.reference.end_exclusive.slice(11,16)} 的通告和撤回总量变化，同时说明 IPv4 资源变化。分别说明哪些可以计算、哪些还不知道，保留实际样本时间。`;
let active,apiReads=[];
const server=createServer((req,res)=>{
 const url=new URL(req.url,'http://localhost');
 const {status,body:value,headers}=fixtureResponse(url,fixtures[active.fixture],{failure:active.failure});
 apiReads.push({path:url.pathname,query:Object.fromEntries(url.searchParams),status,body:value});
 res.writeHead(status,headers);res.end(JSON.stringify(value));
}).listen(0,'127.0.0.1');await once(server,'listening');
const apiBaseUrl=`http://127.0.0.1:${server.address().port}`;
const realFetch=globalThis.fetch,ledger={limitCny:10,remainingCny:10-priorPeakCny,priorPeakCny,priorLedger:priorFile??null,usedPeakCny:0,reservedCny:0,uncertain:false,calls:[]};
const pending=[];
globalThis.fetch=async(url,options)=>{
 const parsed=new URL(String(url));if(parsed.origin===apiBaseUrl)return realFetch(url,options);
 if(parsed.origin!=='https://api.deepseek.com'||parsed.pathname!=='/responses')throw new Error('验证拒绝非白名单网络。');
 await Promise.all(pending);
 if(ledger.uncertain)throw new Error('尚有未知费用，验证停止。');
 const payload=JSON.parse(options.body);assert.equal(payload.model,modelConfig.model);assert.ok(!payload.service_tier||payload.service_tier==='default');
 const bound=requestBound(payload,ledger,ledger.remainingCny);if(bound.maxTokens<32768)throw new Error('预算不足以保持相同输出配置，停止验证。');
 const record={id:ledger.calls.length+1,case:active.id,engine:active.engine,reserveCny:bound.reserveCny,requestBytes:bound.serializedBytes,startedAt:new Date().toISOString()};
 ledger.calls.push(record);ledger.reservedCny=bound.reserveCny;ledger.uncertain=true;await save('费用账本.json',ledger);
 try{
  const response=await realFetch(url,{...options,redirect:'error'});record.status=response.status;
  const settled=response.clone().text().then(async text=>{
   const usage=parseUsage([{body:text}]),cost=usageCharge(usage);record.usage=usage??null;record.costPeakCny=cost;record.endedAt=new Date().toISOString();
   await writeFile(join(output,`原始模型响应-${record.id}.txt`),text.split(modelConfig.apiKey).join('[已隐藏凭据]'),{mode:0o600});
   if(cost!==null&&cost<=record.reserveCny){ledger.usedPeakCny+=cost;ledger.reservedCny=0;ledger.uncertain=false;ledger.remainingCny=ledger.limitCny-ledger.priorPeakCny-ledger.usedPeakCny;}
   await save('费用账本.json',ledger);
  }).catch(async error=>{record.error=String(error);await save('费用账本.json',ledger);});pending.push(settled);return response;
 }catch(error){record.error=String(error);await save('费用账本.json',ledger);throw error;}
};
// 每个模型流的用量落盘后才允许下一轮，避免读取原始流的异步结算与工具循环竞争。
const originals={baseline,candidate};
const results=[],agents={};
await save('试验清单.json',{model:{provider:modelConfig.provider,model:modelConfig.model,thinkingLevel:modelConfig.thinkingLevel},mode:'standard',budgetCny:10,priorPeakCny,fixtureServerSha256:sha(await readFile(new URL('./fixture-response.mjs',import.meta.url))),baselineSha256:sha(await readFile(new URL('../agent-baseline.mjs',import.meta.url))),candidateSha256:sha(await readFile(new URL('../agent.mjs',import.meta.url))),plan,fixtureHashes:fixtures.map(v=>sha(JSON.stringify(v))),docs:docs.map(({source})=>source),comparison:'线上源码基线与同源 SDK 候选；真实模型、冻结人工数据、固定文档检索结果；不代表线上 QMD 验收'});
try{
 for(const item of plan){
  for(const engine of ['C2','C3'].includes(item.id)?['candidate','baseline']:['baseline','candidate']){
   active={...item,engine};apiReads=[];await Promise.all(pending);
   if(item.id!=='C2'){
    await agents[engine]?.close();agents[engine]=await originals[engine]({modelConfig,datasetId:'three-day',apiBaseUrl,historyDir:join(output,engine,item.id),...(engine==='candidate'?{sdk:{}}:{}),onEvent:event=>{
      if(event.type==='tool_execution_start')process.stdout.write(JSON.stringify({case:item.id,engine,tool:event.toolName})+'\n');
    }});
   }else if(engine==='candidate'){
    const file=agents[engine].sdk.sessionFile;await agents[engine].close();
    agents[engine]=await candidate({modelConfig,datasetId:'three-day',apiBaseUrl,historyDir:join(output,engine,'C1'),sdk:{resumeFile:file}});
   }
   const start=performance.now(),agent=agents[engine];
   const timer=setTimeout(()=>agent.stop(),300000);
   const turn=await agent.ask(item.question);clearTimeout(timer);await Promise.all(pending);
   const result={case:item.id,engine,question:item.question,status:turn.status,error:turn.error,answer:turn.answer,seconds:(performance.now()-start)/1000,models:turn.timings.models.length,tools:turn.timings.tools.map(x=>x.name),timings:turn.timings,apiReads,costPeakCny:ledger.calls.filter(c=>c.case===item.id&&c.engine===engine).reduce((s,c)=>s+(c.costPeakCny??c.reserveCny),0)};
   results.push(result);await save('配对结果.json',results);process.stdout.write(JSON.stringify({case:item.id,engine,status:turn.status,seconds:result.seconds,costPeakCny:result.costPeakCny})+'\n');
   if(ledger.uncertain)throw new Error('费用未知，已停止，保留原始记录。');
  }
 }
}finally{for(const agent of Object.values(agents))await agent.close();await Promise.all(pending);server.close();globalThis.fetch=realFetch;}
