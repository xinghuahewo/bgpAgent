// 中文伪代码：先提供合同要求的国家目录，再按原样返回合成比较制品；
// 不支持的业务查询明确缺失，不能用空集合或零填补。
// 绑定 AS 中断记录（outages）时，目录同时按 completed-file 交付的结构返回事件列表，并提供单条详情。
import {createHash} from 'node:crypto';
import {worldResponse} from './world-response.mjs';

const DELIVERY_START='2026-03-01T00:00:00Z';
const LEVELS={high:0,middle:1,low:2};
// 合同：秒级时间，无时区按 Asia/Shanghai；带 Z 或 ±hh:mm 的按其时区（2026-10-12 模型传入 ISO 带偏移时曾使冻结服务崩溃）。
const utc=value=>{
  const text=String(value).trim().replace(' ','T');
  const date=new Date(/(Z|[+-][0-9]{2}:[0-9]{2})$/.test(text)?text:text+'+08:00');
  if(Number.isNaN(date.getTime())) throw new RangeError('时间格式无效');
  return date.toISOString().replace('.000Z','Z');
};
const known=value=>value!==null && value!==undefined && value!=='';

// 字段形状对照 backend/data_pipeline/common/event_records.py 的 convert_anomaly_record 与 overview/input.py 的 overview_item；
// 生命周期对照 results/event_view.py：有结束时间为 ended，检测器显式 NULL 且位于最后交付区间为 ongoing。
export function outageEvent(row,outages) {
  const field=name=>({state:known(row[name])?'recorded':'unknown',value:row[name]??null});
  const time=value=>known(value)?{state:'recorded',value:utc(value),precision:'second'}:{state:'unknown',value:null,precision:null};
  const reference=`as_outage/${row.s_time}/${row.asn}/${row.outage_id}/${outages.source}`;
  const record={schema_version:'anomaly-record/v1',identity:{source_instance:'synthetic',legacy_reference:reference,legacy_id:null},
    association:{state:'matched',candidate_count:1,reasons:[]},raw_fields:structuredClone(row),
    common:{kind:'as_outage',object:{kind:'asn',value:row.asn},start_time:time(row.s_time),end_time:time(row.e_time),
      duration:field('duration'),level:field('outage_level'),level_description:{state:'unknown',value:null},summary:field('event_info')},
    details:Object.fromEntries(['outage_prefixes','max_outage_prefix_num','total_prefix_num','max_outage_prefix_ratio',
      'pre_vp_paths','eve_vp_paths','next_vp_paths'].map(name=>[name,field(name)])),
    limitations:['causal_conclusion_not_supported','formal_admission_not_established','affected_population_not_established',
      'stored_ratio_not_authoritative','path_times_not_inferred_from_event_time']};
  const content_version='sha256:'+createHash('sha256').update(JSON.stringify(record)).digest('hex');
  const families=new Set(row.outage_prefixes.map(prefix=>prefix.includes(':')?'ipv6':'ipv4'));
  const item={reference,content_version,kind:'as_outage',object:row.asn,start_time:utc(row.s_time),end_time:record.common.end_time,
    level:row.outage_level,address_family:families.size>1?'mixed':[...families][0],asns:[row.asn],record_number:row.outage_id,
    lifecycle:{state:row.lifecycle??(known(row.e_time)?'ended':row.e_time===null?'ongoing':'unknown'),basis:'detector_end_time',data_end_exclusive:outages.data_end_exclusive,observed_at:null}};
  return {item,record:{content_version,read_at:outages.data_end_exclusive,record}};
}

function eventListing(url,outages) {
  const get=name=>url.searchParams.get(name);
  const date=get('date');
  const start=get('start_time')?utc(get('start_time')):date?utc(date+' 00:00:00'):DELIVERY_START;
  const end=get('end_time')?utc(get('end_time')):date?new Date(Date.parse(utc(date+' 00:00:00'))+86400000).toISOString().replace('.000Z','Z'):outages.data_end_exclusive;
  if(Date.parse(end)<=Date.parse(start)) throw new RangeError('终点须晚于起点');
  const kind=get('kind')??'all',level=get('level')??'all',q=(get('q')??'').toUpperCase(),sort=get('sort')??'severity';
  const page=Math.max(1,Number(get('page')??1)),pageSize=Math.min(100,Math.max(1,Number(get('page_size')??10)));
  let items=outages.records.map(row=>outageEvent(row,outages).item).filter(item=>Date.parse(start)<=Date.parse(item.start_time) && Date.parse(item.start_time)<Date.parse(end)
    && (!get('country') || get('country')===outages.country) && ['all','as_outage'].includes(kind) && (level==='all' || item.level===level)
    && (!q || ['AS'+item.object,item.object,item.record_number].some(text=>text.toUpperCase().includes(q))));
  items=items.sort((a,b)=>sort==='time'?Date.parse(b.start_time)-Date.parse(a.start_time)
    :LEVELS[a.level]-LEVELS[b.level] || Date.parse(b.start_time)-Date.parse(a.start_time));
  return {query:{date:date??start.slice(0,10),window_mode:date?'day':'range',country:get('country')??undefined,start,end_exclusive:end,kind,hour:null,
      family:get('family')??'all',excluded_unknown_family:0,level,sort,q:get('q')??'',page,page_size:pageSize},
    overview:null,events:{total:items.length,items:items.slice((page-1)*pageSize,page*pageSize),distinct_prefixes:0,page,page_size:pageSize,
      page_count:Math.max(1,Math.ceil(items.length/pageSize))}};
}

export function fixtureResponse(url, fixture, {failure=false,outages,world,method='GET'}={}) {
  if(world)return worldResponse(url,world,{method});
  const {version,collector_id}=fixture.metadata;
  const local=value=>value?.replace('T',' ').slice(0,19);
  const delivery={state:'available',version,binding:{collector:collector_id,
    source_run:'synthetic-quality-evaluation',schema_version:'completed-file-delivery/v1'}};
  let status=200,body;
  if(url.pathname==='/api/v1/core-overview') {
    body={state:'available',version,metadata:{countries:[fixture.query.country],
      interpretation_version:'completed-file-results/v2',result_delivery:delivery}};
    if(outages) {
      if(url.searchParams.has('version') && url.searchParams.get('version')!==version) {status=409;body={state:'version_conflict',version};}
      else {
        Object.assign(body.metadata,{result_delivery:{...delivery,start:DELIVERY_START,end_exclusive:outages.data_end_exclusive,coverage:'partial_window',
          intervals:[{start:DELIVERY_START,end_exclusive:outages.data_end_exclusive}]},
          kinds:['prefix_outage','as_outage','leak','hijack','sub_hijack','country_outage'],data_profile:{timezone:'Asia/Shanghai'}});
        try {Object.assign(body,eventListing(url,outages));}
        catch(error) {
          if(!(error instanceof RangeError)) throw error;
          status=400;body={state:'invalid_query',message:'start_time/end_time 须为有效的秒级时间且终点晚于起点；date 须为 YYYY-MM-DD。'};
        }
      }
    }
  } else if(url.pathname==='/api/v1/core-overview/record' && outages) {
    const ref=url.searchParams.get('ref'),requested=url.searchParams.get('version');
    const found=outages.records.map(row=>outageEvent(row,outages)).find(event=>event.item.reference===ref);
    if(!ref || !requested) {status=400;body={state:'invalid_query',message:'ref 与 version 均为必填。'};}
    else if(requested!==version) {status=409;body={state:'version_conflict',version};}
    else if(!found) {status=404;body={state:'not_found',message:'当前交付没有该记录。'};}
    else body={state:'available',version,item:found.item,record:found.record,
      metadata:{result_delivery:{...delivery,start:DELIVERY_START,end_exclusive:outages.data_end_exclusive,coverage:'partial_window'}}};
  } else if(url.pathname==='/api/v1/features/countries/comparison') {
    const expected={country:fixture.query.country,start_time:local(fixture.query.current.start),
      end_time:local(fixture.query.current.end_exclusive),reference_start_time:local(fixture.query.reference.start),
      reference_end_time:local(fixture.query.reference.end_exclusive)};
    if(Object.entries(expected).some(([key,value])=>key==='country'?url.searchParams.get(key)!==value:!url.searchParams.get(key)||utc(url.searchParams.get(key))!==utc(value))) {
      status=400;body={state:'invalid_query',message:'国家或时间不在冻结输入范围'};
    } else if(url.searchParams.has('version') && url.searchParams.get('version') !== version) {
      status=409;body={state:'version_conflict',version};
    } else if(failure) {
      status=503;body={state:'unavailable',message:'人工故障：来源不可读，未返回业务数值。'};
    } else body=fixture;
  } else if(url.pathname==='/api/v1/healthz') {
    body={status:'ok',service:'synthetic-query-fixture',time:'2026-03-01T00:30:00Z',
      result_delivery:{...delivery,coverage:'partial_window',
        start:'2026-03-01T00:00:00Z',end_exclusive:'2026-03-01T00:30:00Z'}};
  } else {
    status=404;body={state:'not_available',message:'本冻结案例没有提供该入口。'};
  }
  return {status,body,headers:{'content-type':'application/json','x-domeye-result-version':version}};
}
