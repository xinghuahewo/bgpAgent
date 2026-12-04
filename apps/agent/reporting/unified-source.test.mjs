import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,readdir,mkdir,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {createServer} from 'node:http';
import {once,EventEmitter} from 'node:events';
import {createUnifiedReportSource} from './unified-source.mjs';
import {createReportService} from './service.mjs';
const version='delivery_'+'a'.repeat(64),nextVersion='delivery_'+'b'.repeat(64);
async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),'domeye-unified-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const state={version,healths:0,changeAfter:false,badSeries:false,calls:[]};
  const payload=url=>{
    state.calls.push(url.pathname+url.search);
    if(url.pathname==='/api/v1/healthz')return {result_delivery:{state:'available',version:state.changeAfter&&++state.healths>1?nextVersion:state.version,start:'2026-02-27T00:00:00Z',end_exclusive:state.reset?'2026-02-27T00:10:00Z':'2026-02-28T00:10:00Z',...(state.reset?{country_component:{baseline_resets:[{at:'2026-02-27T00:05:00Z'}]}}:{})}};
    if(url.pathname==='/api/v1/core-overview')return {metadata:{countries:['伊朗']}};
    if(url.pathname==='/api/v1/features/ases/candidates')return {metadata:{version:state.version},items:[{asn:'43754',as_name:'合成网络',org_name:'合成组织'}]};
    if(url.pathname==='/api/v1/features/ases/overview')return {scope_kind:'selected_asn',delivery_coverage:{version:state.badAsVersion?nextVersion:state.version},selected_asn:{asn:'43754',as_name:'合成网络',country:'伊朗',series:[{time:state.shiftedAs?'2026-02-27 08:03:00':'2026-02-27 08:00:00',announce:3,withdraw:null,ipv4_prefixes:7}]}};
    assert.equal(url.pathname,'/api/v1/features/countries/series');assert.equal(url.searchParams.get('version'),state.version);
    const start=Date.parse(url.searchParams.get('start_time').replace(' ','T')+'+08:00'),at=new Date(start+300000).toISOString();
    const result={metadata:{collector_id:'rrc25',interpretation_version:'country-feature-series/v4',version:state.badSeries?nextVersion:state.version,units:{ipv4_prefixes:'ipv4_24_covered_block',announce:state.badUnits?'message':'accepted_route_element',withdraw:'accepted_route_element'},coverage:{state:'partial'}},
      data:{activity:[{source:{id:String(start),label:new Date(start).toISOString()},start:new Date(start).toISOString(),end_exclusive:at,announce:4,withdraw:null}],
        resources:[{source:{id:String(start),label:new Date(start).toISOString()},at,ipv4_prefixes:12}]}};
    if(state.reset){const source={id:'new-rib',label:at},end=new Date(start+600000).toISOString();result.data.activity.push({source,start:at,end_exclusive:end,announce:1,withdraw:0});result.data.resources.push({source,at:end,ipv4_prefixes:20});}
    return result;
  };
  const server=createServer((req,res)=>{const url=new URL(req.url,'http://127.0.0.1');if(state.holdSeries&&url.pathname.endsWith('/series')){state.started?.();return;}res.setHeader('content-type','application/json');res.setHeader('x-domeye-result-version',state.version);res.end(JSON.stringify(payload(url)));}).listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>{server.closeAllConnections();server.close();});
  const apiBaseUrl='http://127.0.0.1:'+server.address().port,cacheDir=join(root,'bundles');
  return {root,cacheDir,state,apiBaseUrl,source:createUnifiedReportSource({apiBaseUrl,cacheDir})};
}
test('报告逐请求同版封存，真实分析保留缺口和 Unknown，缺少配对不生成零变化',async t=>{
  const {source,state}=await fixture(t),catalog=await source.catalog();assert.equal(catalog.version,version);assert.deepEqual(catalog.modes,['full','windows']);assert.equal(catalog.entities[0].asn,'43754');
  const frozen=await source.freeze(),manifest=JSON.parse(await readFile(join(frozen.bundleDir,'manifest.json')));
  assert.equal(manifest.delivery_version,version);assert.equal(manifest.adapter,'domeye_unified_api_v1');
  const rows=JSON.parse(await readFile(join(frozen.bundleDir,'country.json')));assert.equal(rows.length,2);assert.equal(rows[0].withdraw,null);assert.notEqual(rows[0].segment,rows[1].segment);
  assert.equal(manifest.prefix_snapshots,null);assert.ok(Object.keys(manifest.source_hashes).includes('country-1'));
  // 所有输入为本测试临时数据，直接运行现有业务分析以验证真实结果结构。
  const actual=fileURLToPath(new URL('../../../scripts/research/bgp_report_workflow.py',import.meta.url));
  const {stdout}=await promisify(execFile)('python3',[actual,'analyze','--bundle',frozen.bundleDir]);const analysis=JSON.parse(stdout);
  assert.ok(analysis.unsupported_questions.some(item=>item.reason_code==='missing_prefix_pairs'));assert.ok(analysis.unsupported_questions.some(item=>item.reason_code==='missing_asn_series'));
  assert.ok(!analysis.facts.some(item=>item.kind==='prefix_transitions'));assert.match(JSON.stringify(analysis),/missing_slots/);
  const path=JSON.parse((await promisify(execFile)('python3',[actual,'path-compare','--bundle',frozen.bundleDir])).stdout);assert.equal(path.facts.length,0);assert.equal(path.unsupported_questions[0].reason_code,'missing_path_input');
  const before=await readFile(join(frozen.bundleDir,'manifest.json'),'utf8');state.version=nextVersion;
  const next=await source.freeze();assert.equal(next.version,nextVersion);assert.notEqual(next.bundleDir,frozen.bundleDir);assert.equal(await readFile(join(frozen.bundleDir,'manifest.json'),'utf8'),before);
});

test('统一 AS 输入配对实际文件区间，缺样本和未知保持原状，版本或时间错位会阻止报告',async t=>{
  const {source,state,cacheDir}=await fixture(t),frozen=await source.freeze({task:{asns:['43754']}});
  const rows=JSON.parse(await readFile(join(frozen.bundleDir,'asn.json'))),metadata=JSON.parse(await readFile(join(frozen.bundleDir,'metadata.json')));
  assert.equal(rows.length,1);assert.equal(rows[0].activity_start,'2026-02-27T00:00:00Z');assert.equal(rows[0].at,'2026-02-27T00:05:00Z');assert.equal(rows[0].withdraw,null);assert.equal(metadata[0].historical_identity_applicability,'Unknown');
  const actual=fileURLToPath(new URL('../../../scripts/research/bgp_report_workflow.py',import.meta.url));
  const analysis=JSON.parse((await promisify(execFile)('python3',[actual,'analyze','--bundle',frozen.bundleDir])).stdout);
  assert.equal(analysis.unsupported_questions.some(item=>item.reason_code==='missing_asn_series'),false);assert.match(JSON.stringify(analysis),/missing_slots/);
  state.badAsVersion=true;await assert.rejects(source.freeze({task:{asns:['43754']}}),{status:409});
  state.badAsVersion=false;state.shiftedAs=true;await assert.rejects(source.freeze({task:{asns:['43754']}}),/唯一对应/);
  assert.equal((await readdir(cacheDir)).length,1);
});

test('同版目录短期复用但每次核对交付，变版后重新读取候选',async t=>{
  const {source,state}=await fixture(t);const first=await source.catalog();first.entities.length=0;
  assert.equal((await source.catalog()).entities.length,1);
  assert.equal(state.calls.filter(path=>path.includes('/ases/candidates')).length,1);
  assert.equal(state.calls.filter(path=>path==='/api/v1/healthz').length,2);
  state.version=nextVersion;assert.equal((await source.catalog()).version,nextVersion);
  assert.equal(state.calls.filter(path=>path.includes('/ases/candidates')).length,2);
});

test('报告在统一数据读取期间可取消，未启动作者或产生模型费用',async t=>{
  const {root,state,apiBaseUrl}=await fixture(t);const repoRoot=join(root,'repo');await mkdir(repoRoot);
  for(const name of ['python','font','model'])await writeFile(join(root,name),'fixture');
  state.holdSeries=true;const started=new Promise(done=>state.started=done);let workers=0;
  const service=await createReportService({config:{repoRoot,stateDir:join(root,'state'),unifiedApiBaseUrl:apiBaseUrl,pythonPath:join(root,'python'),fontPath:join(root,'font'),modelConfigPath:join(root,'model')},spawnWorker:()=>{workers++;throw new Error('不得启动模型');}});
  t.after(()=>service.close());
  const job=await service.create({mode:'full'});assert.ok(job.id);await started;
  const cancelled=await service.cancel(job.id);assert.equal(cancelled.state,'cancelled');
  for(let i=0;i<200 && (await service.status()).busy;i++)await new Promise(done=>setTimeout(done,5));
  assert.equal((await service.status()).busy,false);assert.equal(workers,0);const saved=await service.get(job.id);
  assert.deepEqual(saved.usage,{costCny:0,calls:0,uncertain:false});assert.equal(saved.dataVersion,null);
  await service.close();
});
test('相邻样本遇到新 RIB 仍拆段，不能把时间连续解释为跨段状态连续',async t=>{
  const {source,state}=await fixture(t);state.reset=true;
  const frozen=await source.freeze(),rows=JSON.parse(await readFile(join(frozen.bundleDir,'country.json')));
  assert.equal(rows.length,2);assert.equal(rows[0].activity_end,rows[1].activity_start);assert.notEqual(rows[0].segment,rows[1].segment);
});
test('报告读取中版本变化或接口失败不拼接、不留下半份输入，也不回退旧包',async t=>{
  const {source,state,cacheDir}=await fixture(t);state.badSeries=true;await assert.rejects(source.freeze(),{status:409});assert.deepEqual(await readdir(cacheDir),[]);
  state.badSeries=false;state.badUnits=true;await assert.rejects(source.freeze(),/单位、观察点或结构/);assert.deepEqual(await readdir(cacheDir),[]);
  state.badUnits=false;state.changeAfter=true;await assert.rejects(source.freeze(),{status:409});assert.deepEqual(await readdir(cacheDir),[]);
  source.close();await assert.rejects(source.freeze(),{status:503});
});
test('报告服务无需旧冻结包，使用主业务新包发起任务并公开来源版本',async t=>{
  const {root,apiBaseUrl}=await fixture(t);const repoRoot=join(root,'repo');await mkdir(repoRoot);
  for(const name of ['python','font','model'])await writeFile(join(root,name),'fixture');
  const requests=[];
  const service=await createReportService({config:{repoRoot,stateDir:join(root,'state'),unifiedApiBaseUrl:apiBaseUrl,pythonPath:join(root,'python'),fontPath:join(root,'font'),modelConfigPath:join(root,'model')},spawnWorker:(path,{request})=>{
    requests.push(request);const child=new EventEmitter();setImmediate(()=>child.emit('close',1));return child;
  }});t.after(()=>service.close());
  await assert.rejects(service.create({mode:'windows',asns:['1']}),{status:400});
  const job=await service.create({mode:'full'});assert.equal(job.dataVersion,null);assert.equal(job.dataSource,'unified');
  for(let i=0;i<100 && !requests.length;i++)await new Promise(done=>setTimeout(done,5));
  assert.equal(requests.length,1);const manifest=JSON.parse(await readFile(join(requests[0].bundleDir,'manifest.json')));assert.equal(manifest.delivery_version,version);
  assert.equal((await service.get(job.id)).dataVersion,version);
  assert.ok(!JSON.stringify(job).includes(root));
  // 等模拟 worker 完成最终落盘后再删临时目录，避免把测试清理与业务保存人为交错。
  for(let i=0;i<200 && (await service.status()).busy;i++)await new Promise(done=>setTimeout(done,5));
  assert.equal((await service.status()).busy,false);await service.close();
});
