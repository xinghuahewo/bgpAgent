// 从问数同一入口发现当前交付，逐日读取并验证同版，再保存本次报告输入；失败不回退旧包。
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {rm} from 'node:fs/promises';
import {ReportError,privateDirectory,atomicJson,hash,readSafe} from './store.mjs';
const stamp=value=>new Date(value).toISOString().replace('.000Z','Z');
const local=value=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).format(new Date(value));
export function createUnifiedReportSource({apiBaseUrl,cacheDir,fetcher=fetch}){
  const controller=new AbortController();
  let catalogCache;
  async function read(path,query={},signal){
    const url=new URL(path,apiBaseUrl);for(const [key,value] of Object.entries(query))url.searchParams.set(key,value);
    let response;
    try{
      // AS 目录需要跨文件聚合；保持规定时限，并响应会话或报告的主动取消。
      const timeout=path.startsWith('/api/v1/features/ases/')?30_000:10_000;
      response=await fetcher(url,{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(timeout),...(signal?[signal]:[])]),redirect:'error'});
      if(!response.ok)throw new ReportError(response.status===409?409:503,'最新统一数据读取未完成；未回退到旧数据包。');
      const chunks=[];let bytes=0;
      for await(const chunk of response.body){bytes+=chunk.length;if(bytes>8*1024*1024)throw new ReportError(503,'统一数据响应过大，请缩小报告范围。');chunks.push(chunk);}
      const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      return {request:{path,query},body,version:response.headers.get('x-domeye-result-version'),retrievedAt:new Date().toISOString()};
    }catch(error){if(error instanceof ReportError)throw error;throw new ReportError(503,'暂时无法读取最新统一数据；历史报告仍可打开。');}
  }
  async function discover(signal){
    const health=await read('/api/v1/healthz',{},signal),delivery=health.body.result_delivery;
    if(delivery?.state!=='available'||!/^delivery_[a-f0-9]{64}$/.test(delivery.version??'')||!Number.isFinite(Date.parse(delivery.start))||!Number.isFinite(Date.parse(delivery.end_exclusive))||Date.parse(delivery.start)>=Date.parse(delivery.end_exclusive))throw new ReportError(503,'最新统一交付的版本或覆盖尚不可用。');
    const scope={collector:'rrc25',country:'IR',start:stamp(delivery.start),end:stamp(delivery.end_exclusive),timezone:'UTC'};
    if(Date.parse(scope.end)-Date.parse(scope.start)>31*86400_000)throw new ReportError(503,'当前交付超过报告支持的 31 天范围，需增加报告时间范围选择。');
    return {health,scope,version:delivery.version};
  }
  return {
    close:()=>controller.abort(),
    async catalog({signal}={}){
      const {scope,version}=await discover(signal);
      if(catalogCache?.value.version===version&&catalogCache.expires>Date.now())return structuredClone(catalogCache.value);
      const candidates=await read('/api/v1/features/ases/candidates',{country:'伊朗',start_time:local(scope.start),end_time:local(scope.end),version,page:1,page_size:50,sort:'activity',order:'desc'},signal);
      if(candidates.body.metadata?.version!==version||(candidates.version&&candidates.version!==version))throw new ReportError(409,'报告目录读取期间版本变化，请重新读取。');
      if(!Array.isArray(candidates.body.items))throw new ReportError(503,'统一 AS 目录结构无效。');
      const defaults={reference:{start:'2026-02-27T00:00:00Z',end:'2026-02-27T06:00:00Z'},comparison:{start:'2026-02-28T09:00:00Z',end:'2026-02-28T15:00:00Z'}};
      const value={scope,version,entities:candidates.body.items.map(item=>({asn:item.asn,name:item.as_name||`AS${item.asn}`,organization:item.org_name||'Unknown'})),modes:['full','windows'],
        defaults:Object.values(defaults).every(window=>window.start>=scope.start&&window.end<=scope.end)?defaults:null,
        note:'使用当前统一交付的国家和指定 AS 时序，每份最多 8 个 AS。目录展示活动量靠前的 50 个候选，可在聊天中指定其他 ASN。缺测不补零；固定前缀配对与逐端点路径仍未接入。'};
      // 短期复用同版目录；每次仍先核对当前交付，变版立即重新读取。
      catalogCache={value,expires:Date.now()+60_000};return structuredClone(value);
    },
    async freeze({signal,task={}}={}){
      const {health,scope,version}=await discover(signal);
      // 时间相邻不代表跨 RIB 连续；沿交付声明的重新建态边界拆段。
      const component=health.body.result_delivery.country_component;
      const boundaries=[...(component?.baseline_resets??[]).map(item=>Date.parse(item.at)),...(component?.segments??[]).map(item=>Date.parse(item.start))];
      if(boundaries.some(value=>!Number.isFinite(value)))throw new ReportError(503,'统一交付的重新建态边界无效，不能推定跨段连续。');
      const directory=await privateDirectory(join(cacheDir,randomUUID())),sources={},tables={};
      async function save(name,value){await atomicJson(directory,name+'.json',value);const bytes=await readSafe(directory,name+'.json');return {file:name+'.json',sha256:hash(bytes)};}
      async function receipt(name,value){sources[name]={...await save('source-'+name,value),version};}
      try{
        await receipt('health',health);
        const firstEnd=Math.min(Date.parse(scope.start)+3600_000,Date.parse(scope.end));
        const directoryResponse=await read('/api/v1/core-overview',{start_time:local(scope.start),end_time:local(firstEnd)},signal);
        await receipt('catalog',directoryResponse);
        const countries=directoryResponse.body.metadata?.countries;
        const country=Array.isArray(countries)?countries.find(name=>typeof name==='string'&&['Iran','伊朗','IR'].includes(name)):null;
        if(!country)throw new ReportError(503,'当前国家目录没有可确认的伊朗名称，未使用旧目录代替。');
        const rows=[],resourceOnly=[];let segment=0,previousEnd=null;
        for(let start=Date.parse(scope.start),chunk=0;start<Date.parse(scope.end);chunk++){
          const end=Math.min(start+86400_000,Date.parse(scope.end));
          const response=await read('/api/v1/features/countries/series',{country,start_time:local(start),end_time:local(end),version},signal);
          const value=response.body;
          if(value.metadata?.version!==version || (response.version && response.version!==version))throw new ReportError(409,'生成输入期间统一版本变化，未拼接不同版本；请重新开始报告。');
          if(String(value.metadata.collector_id).toLowerCase()!=='rrc25'||value.metadata.interpretation_version!=='country-feature-series/v4'||value.metadata.units?.ipv4_prefixes!=='ipv4_24_covered_block'||['announce','withdraw'].some(key=>value.metadata.units?.[key]!=='accepted_route_element')||!Array.isArray(value.data?.activity)||!Array.isArray(value.data?.resources))throw new ReportError(503,'当前国家序列的单位、观察点或结构未通过校验。');
          await receipt('country-'+chunk,response);
          const resources=new Map(value.data.resources.map(row=>[row.source.id,row]));
          const activities=[...value.data.activity].sort((a,b)=>Date.parse(a.start)-Date.parse(b.start));
          for(const row of activities){
            const a=Date.parse(row.start),b=Date.parse(row.end_exclusive),resource=resources.get(row.source.id);
            if(a<start||b>end||b-a!==300_000||a<(previousEnd??a))throw new ReportError(503,'统一样本区间不是不重叠的五分钟窗口，未套用旧报告口径。');
            if(resource && Date.parse(resource.at)!==b)throw new ReportError(503,'同文件资源时点与活动区间不一致。');
            if(boundaries.some(value=>value>a&&value<b))throw new ReportError(503,'样本跨越重新建态边界，不能套用连续五分钟口径。');
            if(previousEnd!==a||boundaries.includes(a))segment++;previousEnd=b;
            const known=value=>value===null||Number.isFinite(value)&&value>=0;
            if(!known(row.announce)||!known(row.withdraw)||resource&&!known(resource.ipv4_prefixes))throw new ReportError(503,'统一样本值无效，不能解释为零。');
            rows.push({row_id:'row_'+hash(version+row.source.id).slice(0,20),entity:'country',segment:'segment_'+segment,source_day:stamp(a).slice(0,10),activity_start:stamp(a),activity_end:stamp(b),at:stamp(b),
              resource:resource?.ipv4_prefixes??null,announce:row.announce,withdraw:row.withdraw,source_key:row.source.id,source_receipt:'source-country-'+chunk+'.json'});
            resources.delete(row.source.id);
          }
          resourceOnly.push(...resources.values());start=end;
        }
        if(!rows.length)throw new ReportError(503,'统一来源没有可用于报告的国家活动窗口；未生成空报告。');
        // AS 文件标签与同版国家来源区间逐点配对；不凭标签猜时刻，也不填补缺失样本。
        const asnRows=[],metadata=[],byLabel=new Map(rows.map(row=>[local(row.activity_start),row]));
        for(const asn of task.asns??[]){
          const response=await read('/api/v1/features/ases/overview',{asn,start_time:local(scope.start),end_time:local(scope.end)},signal);
          if(response.version!==version||response.body.delivery_coverage?.version!==version)throw new ReportError(409,'AS 数据读取期间版本变化，未混用报告输入。');
          const selected=response.body.selected_asn;
          if(response.body.scope_kind!=='selected_asn'||String(selected?.asn)!==asn||!Array.isArray(selected?.series)||!selected.series.length)throw new ReportError(503,`AS${asn} 在当前范围没有可读取的时序，未用零或旧数据代替。`);
          if(selected.country!==country)throw new ReportError(503,`AS${asn} 的当前国家参考与报告范围不符，不能直接归入伊朗。`);
          await receipt('as-'+asn,response);
          const seen=new Set();
          for(const sample of selected.series){
            const source=byLabel.get(sample.time);
            if(!source||seen.has(sample.time))throw new ReportError(503,`AS${asn} 的文件标签不能与同版五分钟区间唯一对应。`);
            seen.add(sample.time);
            if(['announce','withdraw','ipv4_prefixes'].some(key=>sample[key]!==null&&(!Number.isFinite(sample[key])||sample[key]<0)))throw new ReportError(503,'AS 样本值无效，不能解释为零。');
            asnRows.push({...source,row_id:'row_'+hash(version+asn+source.source_key).slice(0,20),entity:asn,resource:sample.ipv4_prefixes,announce:sample.announce,withdraw:sample.withdraw,source_receipt:'source-as-'+asn+'.json'});
          }
          metadata.push({row_id:'row_'+hash(version+'metadata'+asn).slice(0,20),asn,as_name:selected.as_name??'',org_name:selected.org_name??'',iran_static_reference:true,historical_identity_applicability:'Unknown',source_receipt:'source-as-'+asn+'.json'});
        }
        const after=await discover(signal);if(after.version!==version)throw new ReportError(409,"保存输入时数据版本发生变化，请重新开始报告。");
        await receipt('health-confirmation',after.health);
        for(const [name,value] of Object.entries({country:rows,asn:asnRows,metadata,prefix_states:[],path_states:{prefixes:[],peers:[],before:[],after:[],scope:{availability:'not_computed'}}}))tables[name]={...await save(name,value),rows:Array.isArray(value)?value.length:0};
        await receipt('resource-only',{note:'资源点无同次完整活动区间，仅保留原始快照，未混入五分钟连续分析。',rows:resourceOnly});
        const manifest={schema_version:1,adapter:'domeye_unified_api_v1',scope:{...scope,event_date:'2026-02-28'},parameters:{cadence_seconds:300,event_window_days:2,p95_method:'nearest_rank',candidate_jump_fraction:.01,candidate_alternative_fractions:[.005,.02],candidate_min_samples:3,max_candidates:8},
          prefix_snapshots:null,source_hashes:sources,tables,delivery_version:version,
          adapter_metadata:{resource_unit:'ipv4_24_covered_block',activity_unit:'accepted_route_element',source_specific_limits:'当前统一交付的国家与用户指定 AS Feature。AS 标签与同版五分钟来源区间配对，实际缺样本保留缺测；机构国家为静态参考，历史适用性 Unknown。固定前缀状态和路径未接入；处理覆盖不证明源端采集完整。',event_date_note:'沿用伊朗事件报告的 2026-02-28 对照日期；不是从曲线推定的发生时间。'}};
        const saved=await save('manifest',manifest);
        return {bundleDir:directory,manifestSha256:saved.sha256,scope,version};
      }catch(error){await rm(directory,{recursive:true,force:true});throw error;}
    },
  };
}
