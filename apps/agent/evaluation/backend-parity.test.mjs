// 只运行后端纯函数或以人工读取替身调用参数边界；不导入数据库配置、不连接业务服务。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeWorld, iso } from './frozen-worlds.mjs';
import { worldResponse, summarizeFrozenSeries } from './world-response.mjs';
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const python = (script, value) =>
  JSON.parse(
    execFileSync('python3', ['-c', script], {
      cwd: repo,
      input: JSON.stringify(value),
      encoding: 'utf8',
      timeout: 10000,
    }),
  );
const normalize = (value) =>
  Array.isArray(value)
    ? value.map(normalize)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v)]))
      : typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)
        ? iso(value)
        : typeof value === 'number'
          ? Math.round(value * 1e9) / 1e9
          : value;

test('冻结响应的空值原因与后端纯函数一致，已观测零不标成缺失', () => {
  const core = worldResponse(new URL('http://fixture/api/v1/core-overview?date=2026-03-01'), makeWorld({caseId:'C46'})).body;
  const expectedCore = python(`import ast,json,sys
path='backend/services/core_overview_service.py';tree=ast.parse(open(path).read())
exec(compile(ast.Module(body=[n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name=='_with_scale_states'],type_ignores=[]),path,'exec'))
print(json.dumps(_with_scale_states(json.load(sys.stdin))))`, core);
  assert.deepEqual(core.overview, expectedCore.overview);
  for (const selected of [false,true]) for (const announce of [0,60,null]) {
    const world=makeWorld({caseId:'C32'});world.profiles=[{asn:'64500',announce,ipv4_prefix_change:5}];
    const body=worldResponse(new URL('http://fixture/api/v1/features/ases/overview?'+new URLSearchParams({
      start_time:'2026-03-01 08:00:00',end_time:'2026-03-01 08:30:00',...(selected?{asn:'64500'}:{})})),world).body;
    const profile=selected?body.selected_asn:Object.values(body).filter(Array.isArray).flat().find(p=>p?.asn==='64500');
    assert.ok(profile);
    const current={ipv4_prefixes:profile.ipv4_prefixes,ipv6_prefixes:profile.ipv6_prefixes,ipv4_addresses:profile.ipv4_addresses};
    const baseline={ipv4_prefixes:profile.ipv4_prefix_change===null?null:profile.ipv4_prefixes-profile.ipv4_prefix_change,ipv6_prefixes:null,ipv4_addresses:null};
    const expected=python(`import json,sys,runpy
x=json.load(sys.stdin);f=runpy.run_path('backend/services/feature_statistics.py');p=x['profile']
row={k:p[k] for k in ('announce','withdraw','peak_updates','sample_count','previous_sample_count')}
activity=f['activity_summary'](row,previous_queried=not x['selected'])
reasons={**activity['null_reasons'],**f['resource_null_reasons'](p,x['current'],x['baseline']),'volatility':'fewer_than_two_samples'}
print(json.dumps(reasons))`,{profile,current,baseline,selected});
    assert.deepEqual(profile.null_reasons,expected);
    if(announce===0)assert.ok(!Object.hasOwn(profile.null_reasons,'announce'));
  }
});

test('分桶结果与后端 series_statistics 纯函数逐字段一致', () => {
  for (const fixture of ['S1', 'S2']) {
    const w = makeWorld({ fixture }),
      url = new URL(
        'http://fixture/api/v1/features/countries/series?' +
          new URLSearchParams({
            country: '测试甲区',
            start_time: '2026-03-01 08:00:00',
            end_time: '2026-03-01 08:30:00',
          }),
      );
    const body = worldResponse(url, w).body;
    for (const seconds of [180, 900, 1800]) {
      const expected = python(
        `import sys,json,runpy
def dates(x):
    if isinstance(x,dict): return {k:dates(v) for k,v in x.items()}
    if isinstance(x,list): return [dates(v) for v in x]
    return x[:-1]+'+00:00' if isinstance(x,str) and x.endswith('Z') else x
x=json.load(sys.stdin)
f=runpy.run_path('backend/services/series_statistics.py')['summarize_series']
print(json.dumps(f(dates(x['payload']),x['seconds'])))`,
        { payload: body, seconds },
      );
      assert.deepEqual(normalize(summarizeFrozenSeries(body, seconds)), normalize(expected));
    }
  }
});

test('Core 默认日期和互斥错误直接对照后端 get_core_overview 参数边界', () => {
  const queries = [
    {},
    { date: '2026-03-01', hour: '23' },
    { date: '2026-02-30' },
    { date: '2026-04-01' },
    { start_time: '2026-03-01 08:00:00', end_time: '2026-03-01 08:30:00', hour: '8' },
    { start_time: '2026-03-01 08:00:00', end_time: '2026-03-01 08:30:00' },
  ];
  const actual = python(
    `import ast,json,sys,re
from datetime import datetime,timedelta
from zoneinfo import ZoneInfo
def functions(path,names):
    tree=ast.parse(open(path).read())
    exec(compile(ast.Module(body=[n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name in names],type_ignores=[]),path,'exec'),globals())
class OverviewError(Exception):
    def __init__(self,msg,status=503): self.status=status
class DailyIndex: pass
class DeliveredIndex:
    days=['2026-03-01']
    def query(self,response): return response
profile=json.load(open('config/data-profile.json')); ZONE=ZoneInfo(profile['timezone'])
manifest={'data_profile':profile,'source':{},'window':{'start':'2026-03-01T00:00:00+08:00','end_exclusive':'2026-03-02T00:00:00+08:00'},'kinds':['as_outage'],'interpretation_version':'completed-file-results/v2'}
_load=lambda:(manifest,DeliveredIndex(),'synthetic')
attach_rib_statistics=lambda x:x
functions('backend/services/resource_service.py',{'_time'})
functions('backend/services/core_overview_service.py',{'get_core_overview', '_with_scale_states'})
results=[]
for params in json.load(sys.stdin):
    try: results.append({'status':200,'query':get_core_overview(params)['query']})
    except OverviewError as e: results.append({'status':e.status})
print(json.dumps(results))`,
    queries,
  );
  for (const [i, q] of queries.entries()) {
    const r = worldResponse(
      new URL('http://fixture/api/v1/core-overview?' + new URLSearchParams(q)),
      makeWorld({ caseId: 'C9' }),
    );
    assert.equal(r.status, actual[i].status, JSON.stringify(q));
    if (r.status === 200)
      for (const key of ['date', 'start', 'end_exclusive', 'hour', 'page', 'page_size', 'sort'])
        assert.equal(normalize(r.body.query[key]), normalize(actual[i].query[key]), key);
  }
});

test('AS limit 与最近事件 page_size 的截断对照后端实际函数', () => {
  const inputs = ['1', '3', '10', '100', 'bad', '0'];
  const expected = python(
    `import ast,json,sys
from datetime import datetime
def functions(names):
    path='backend/services/asn_service.py'; tree=ast.parse(open(path).read())
    exec(compile(ast.Module(body=[n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name in names],type_ignores=[]),path,'exec'),globals())
conn_11=None
_parse_range=lambda *a,**k:(datetime(2026,3,1),datetime(2026,3,2),None)
_delivery_coverage=lambda *a:(None,None)
get_as_exact_event_rows=lambda **k:(list(range(k['page_size'])),60)
deal_event=lambda event_rows:event_rows
functions({'_parse_limit','_normalize_asn','get_asn_recent_events'})
print(json.dumps([{'limit':_parse_limit(v),'events':get_asn_recent_events('', '',asn='AS64500',page_size=v)} for v in json.load(sys.stdin)]))`,
    inputs,
  );
  for (const [i, v] of inputs.entries()) {
    const w = makeWorld({ caseId: 'C27' });
    w.profiles = Array.from({ length: 20 }, (_, n) => ({
      asn: String(64500 + n),
      announce: n + 1,
    }));
    w.records = Array.from({ length: 60 }, (_, n) => ({
      ...w.records[0],
      asn: '64500',
      outage_id: String(n),
    }));
    const base = { start_time: '2026-03-01 08:00:00', end_time: '2026-03-01 08:30:00' };
    const req = (p, q) =>
      worldResponse(
        new URL(
          'http://fixture/api/v1/features/ases/' + p + '?' + new URLSearchParams({ ...base, ...q }),
        ),
        w,
      );
    assert.equal(req('overview', { limit: v }).body.update_rankings.length, expected[i].limit);
    const r = req('events', { asn: 'AS64500', page_size: v });
    assert.equal(r.body.data.length, expected[i].events.data.length);
    assert.equal(r.body.total_page, expected[i].events.total_page);
    assert.equal(r.body.record_count, expected[i].events.record_count);
  }
});
