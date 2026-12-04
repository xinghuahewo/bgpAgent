// 人工输入经实际后端的国家档案函数格式化；只提取函数，不导入运行配置或连接数据库。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const script = String.raw`
import ast,json,sys,datetime,hashlib,runpy
from collections import Counter,defaultdict
from ast import literal_eval
x=json.load(sys.stdin);w=x['world']
pins={'backend/services/country_service.py':'cd72c4c1e57ce07d9f720c75bb4bd67d02ba443d909f4ebeb02491b3a19a245e','backend/services/feature_statistics.py':'6169770c32f31f8e30d0f1f741e371329efcc1f8271042801d52e3b19f1b435a'}
for path,expected in pins.items():
 raw=open(path,'rb').read()
 if hashlib.sha256(raw).hexdigest()!=expected:raise RuntimeError('后端格式化实现已变化，须重新核对测试绑定')
globals().update({k:v for k,v in runpy.run_path('backend/services/feature_statistics.py').items() if not k.startswith('__')})
names={'_parse_range','_parse_limit','_row_value','_int_value','_nullable_int','_time_value','_change_rate','_delta','_country_values','_event_counters','_feature_point','_country_profile','_ranking','get_country_workbench'}
tree=ast.parse(open('backend/services/country_service.py').read())
conn_11=object()
exec(compile(ast.Module(body=[n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name in names],type_ignores=[]),'backend/services/country_service.py','exec'),globals())
def local(value):
 t=datetime.datetime.fromisoformat(value.replace('Z','+00:00'))
 return (t.astimezone(datetime.timezone(datetime.timedelta(hours=8))).replace(tzinfo=None) if t.tzinfo else t)
rows=[{**p,'time':local(p['t'])} for p in w['legacyCountryRows']]
def aggregates(conn,previous_start,current_start,end_time):
 out=[]
 for country in w['countries']:
  current=[p for p in rows if p['country']==country and current_start<=p['time']<end_time]
  previous=[p for p in rows if p['country']==country and previous_start<=p['time']<current_start]
  if not current and not previous:continue
  def total(points,key):return sum(p[key] for p in points) if points and all(p.get(key) is not None for p in points) else None
  newest=max(current,key=lambda p:p['time']) if current else {}
  baseline=max(previous,key=lambda p:p['time']) if previous else {}
  values={'country':country,'announce':total(current,'announce'),'withdraw':total(current,'withdraw'),'previous_announce':total(previous,'announce'),'previous_withdraw':total(previous,'withdraw'),'sample_count':len(current),'previous_sample_count':len(previous),'latest_observation':newest.get('time'),'peak_updates':max((p['announce']+p['withdraw'] for p in current),default=None),'peak_time':max(current,key=lambda p:p['announce']+p['withdraw'])['time'] if current else None}
  for target,key in [('ipv4_prefixes','v4Prefix_num'),('ipv6_prefixes','v6Prefix_num'),('ipv4_addresses','v4IP_num')]:values[target]=newest.get(key);values['baseline_'+target]=baseline.get(key)
  out.append(values)
 return out
def events(conn,start_time,end_time):
 return [{'attacked_country':[p['country']],'event_count':1,'level':p.get('outage_level','')} for p in w['records'] if start_time<=local(p['s_time'])<end_time]
def feature_series(conn,country,start_time,end_time):
 return [{'time':p['time'],'announce':p['announce'],'withdraw':p['withdraw'],'ipv4_prefixes':p['v4Prefix_num'],'ipv6_prefixes':p['v6Prefix_num'],'ipv4_addresses':p['v4IP_num']} for p in rows if p['country']==country and start_time<=p['time']<end_time]
get_country_feature_aggregates=aggregates
get_country_event_counts=events
get_country_sparklines=lambda **kwargs:[]
get_country_feature_series=feature_series
_cached_country_result=lambda key:None
_store_country_result=lambda key,value:value
result=get_country_workbench(**x['query'])
print(json.dumps({'status':result[1],'body':result[0]} if isinstance(result,tuple) else {'status':200,'body':result}))
`;

export function countryOverview(url, world) {
  if (!Array.isArray(world.legacyCountryRows))
    return {status:501, fixtureGap:'missing_country_feature_rows', body:{state:'fixture_unimplemented',message:'国家统计原始输入未准备'}};
  const keys = ['start_time','end_time','country','limit'];
  const query = Object.fromEntries(keys.filter(key => url.searchParams.has(key)).map(key => [key,url.searchParams.get(key)]));
  const output = execFileSync('python3', ['-I','-c',script], {
    cwd:repo, input:JSON.stringify({world,query}), encoding:'utf8', timeout:10000,
    env:{PATH:process.env.PATH,LANG:'C.UTF-8',PYTHONDONTWRITEBYTECODE:'1'},
  });
  return JSON.parse(output);
}

const comparisonScript = String.raw`
import ast,json,sys,datetime,hashlib,runpy,re
def timestamps(value):
 if isinstance(value,str) and re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z',value):return value[:-1]+'+00:00'
 if isinstance(value,list):return [timestamps(item) for item in value]
 if isinstance(value,dict):return {key:timestamps(item) for key,item in value.items()}
 return value
raw=json.load(sys.stdin)
x=timestamps(raw)
pins={'backend/services/country_service.py':'cd72c4c1e57ce07d9f720c75bb4bd67d02ba443d909f4ebeb02491b3a19a245e','backend/services/country_comparison.py':'e2fc66ff28add2354f672f258b5ba63885bbfc5ea9f6991b3d39f9b3b879b219','backend/services/series_statistics.py':'7473cae1d24baafc6f785c4cf12e547d7b297d5224db5a66c795113f20028b78'}
for path,expected in pins.items():
 if hashlib.sha256(open(path,'rb').read()).hexdigest()!=expected:raise RuntimeError('后端比较实现已变化，须重新核对测试绑定')
parse_scope={'datetime':datetime}
tree=ast.parse(open('backend/services/country_service.py').read())
exec(compile(ast.Module(body=[n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name=='_parse_range'],type_ignores=[]),'backend/services/country_service.py','exec'),parse_scope)
scope={'datetime':datetime.datetime,'_parse_range':parse_scope['_parse_range'],'summarize_series':runpy.run_path('backend/services/series_statistics.py')['summarize_series']}
tree=ast.parse(open('backend/services/country_comparison.py').read())
exec(compile(ast.Module(body=[n for n in tree.body if isinstance(n,ast.FunctionDef)],type_ignores=[]),'backend/services/country_comparison.py','exec'),scope)
def reader(kind,**query):
 q=x['query']
 side='reference' if (query['start_time'],query['end_time'])==(q['reference_start_time'],q['reference_end_time']) else 'current'
 return x['payloads'][side][kind]
scope['get_country_series']=lambda **query:reader('features',**query)
scope['get_as_outage_feature']=lambda **query:reader('as_outage',**query)
scope['get_prefix_outage_feature']=lambda **query:reader('prefix_outage',**query)
if 'frozenComparison' in raw:
 result=raw['frozenComparison']
 before,after=result['query']['current'],result['query']['reference']
 same_duration=before['seconds']==after['seconds']
 result['query']['reference'],result['query']['current']=before,after
 def summary(metric,reading):
  if metric['statistic']=='window_total':
   return {'kind':'window_count','unit':metric['unit'],'total':reading['value'],'known_window_sum':reading['known_window_sum'],'source_intervals':reading['source_intervals']}
  return {'kind':'point','unit':metric['unit'],'last':reading}
 result['metrics']={name:scope['_comparison_metric'](summary(metric,metric['current']),summary(metric,metric['reference']),{key:value for key,value in metric.items() if key not in {'unit','statistic','reference','current','comparison'}},same_duration) for name,metric in result['metrics'].items()}
else:
 result=scope['get_country_comparison'](**x['query'])
print(json.dumps({'status':result[1],'body':result[0]} if isinstance(result,tuple) else {'status':200,'body':result}))
`;

// 使用同一份人工输入的原始时序，通过实际后端统计规则处理未观测窗口。
export function comparisonFromSeries(query, payloads) {
  return JSON.parse(execFileSync('python3', ['-I','-c',comparisonScript], {
    cwd:repo, input:JSON.stringify({query,payloads}), encoding:'utf8', timeout:10000,
    env:{PATH:process.env.PATH,LANG:'C.UTF-8',PYTHONDONTWRITEBYTECODE:'1'},
  }));
}

// 只交换已经冻结的两个整窗读数，用实际后端规则重算差值；不推断窗内样本。
export function reverseFrozenComparison(comparison) {
  return JSON.parse(execFileSync('python3', ['-I','-c',comparisonScript], {
    cwd:repo, input:JSON.stringify({frozenComparison:comparison}), encoding:'utf8', timeout:10000,
    env:{PATH:process.env.PATH,LANG:'C.UTF-8',PYTHONDONTWRITEBYTECODE:'1'},
  }));
}

export function independentStatistics(url, world) {
  const rollup = url.pathname.endsWith('/result-rollups');
  const rows = rollup ? world.rollupPeriods : world.independentResourceRows;
  if (!Array.isArray(rows) || rows.length)
    return {status:501, fixtureGap:'independent_statistics_not_frozen', body:{state:'fixture_unimplemented',message:'独立统计输入尚未核对'}};
  const q = url.searchParams;
  const time = value => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})?$/.test(value)) throw new RangeError('时间格式错误');
    const normalized = value.replace(' ', 'T');
    const date = new Date(/(?:Z|[+-]\d{2}:\d{2})$/.test(normalized) ? normalized : normalized + '+08:00');
    if (!Number.isFinite(date.valueOf())) throw new RangeError('时间格式错误');
    return date;
  };
  const start = time(q.get('start_time')), end = time(q.get('end_time'));
  const profile = JSON.parse(readFileSync(new URL('../../../config/data-profile.json', import.meta.url)));
  if (!(new Date(profile.window_start) <= start && start < end && end <= new Date(profile.window_end_exclusive)))
    throw new RangeError('时间窗口超出项目数据范围');
  const local = value => new Date(+value + 28800000).toISOString().slice(0,19) + '+08:00';
  const query = {start:local(start),end_exclusive:local(end),timezone:'Asia/Shanghai',window_boundary:'[start,end)'};
  if (!rollup) {
    if ([...q.keys()].some(key => !['start_time','end_time'].includes(key))) throw new RangeError('资源统计仅接受起止时间');
    return {status:200,body:{state:'not_calculated',query:{...query,scope:'global'},points:[],message:'查询窗口内尚无独立 RIB 资源统计'}};
  }
  if ([...q.keys()].some(key => !['start_time','end_time','grain','scope','subject','family'].includes(key))) throw new RangeError('含有不支持的汇总查询参数');
  const grain=q.get('grain') ?? 'hour', scope=q.get('scope') ?? 'collect', subject=q.get('subject') ?? '', family=q.get('family') ?? 'all';
  if (!['hour','day'].includes(grain) || !['collect','country','asn'].includes(scope) || !['all','ipv4','ipv6','unknown'].includes(family) ||
      (scope==='collect' ? Boolean(subject) : !subject.trim() || subject.length>128) || end-start>31*86400000)
    throw new RangeError('汇总查询对象、粒度或时间范围无效');
  return {status:200,body:{state:'not_calculated',rule:'completed-result-rollups/v1',query:{...query,grain,scope,subject,family},
    definitions:{announce:{unit:'accepted_route_element',aggregation:'sum_nonoverlapping_windows'},withdraw:{unit:'accepted_route_element',aggregation:'sum_nonoverlapping_windows'},
      ipv4_blocks:{unit:'covered_ipv4_24_block',aggregation:'last_sample_and_sample_peak'},ipv6_blocks:{unit:'covered_ipv6_48_block',aggregation:'last_sample_and_sample_peak'},
      ipv4_addresses:{unit:'covered_ipv4_24_block_times_256',aggregation:'last_sample_and_sample_peak'},event_starts:{unit:'incident',aggregation:'distinct_incident_by_start'}},
    points:[],summary:null,limitations:['仅累计实际采样；稀疏缺行不表示零','资源为末个采样值和采样峰值，不能跨对象加总','事件为采集范围内六类开始数，不是指定国家或 ASN 的关联事件数','结束未知不表示持续中或已恢复','国家增强与深层 Trend 未接入','历史参考适用性 Unknown']}};
}
