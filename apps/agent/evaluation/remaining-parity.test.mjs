// 用人工原始行调用后端实际格式化与筛选函数；不连接数据库或加载运行配置。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeWorld } from './frozen-worlds.mjs';
import { worldResponse } from './world-response.mjs';
import { validateFrozenResponse } from './frozen-contract.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
function python(script, input, pandas = false) {
  return JSON.parse(
    execFileSync(pandas ? `${repo}backend/.venv/bin/python` : 'python3', ['-c', script], {
      cwd: repo,
      input: JSON.stringify(input),
      encoding: 'utf8',
      timeout: 10000,
    }),
  );
}

test('名单成员没有 Feature 样本时，空档案逐字段对照后端，不能伪造默认60或资源106', () => {
  const world = makeWorld({ caseId: 'C28' });
  const response = worldResponse(
    new URL(
      'http://fixture/api/v1/features/ases/overview?asn=64503&start_time=2026-03-01+08:00:00&end_time=2026-03-01+08:30:00',
    ),
    world,
  );
  assert.equal(response.status, 200);
  assert.equal(validateFrozenResponse('/api/v1/features/ases/overview', response).valid, true);
  const expected = python(
    `import ast,json,sys,datetime,types,runpy
globals().update({k:v for k,v in runpy.run_path('backend/services/feature_statistics.py').items() if not k.startswith('__')})
data_loader=types.SimpleNamespace(as_info={},important_as_dict={})
get_asn_identity=lambda asn:{}
get_as_importance=lambda info,asn:False
path='backend/services/asn_service.py'; tree=ast.parse(open(path).read())
names={'_static_profile','_asn_profile','_normalize_asn','_row_value','_int_value','_nullable_int','_float_value','_rank_value','_time_value','_change_rate','_delta'}
exec(compile(ast.Module(body=[n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name in names],type_ignores=[]),path,'exec'),globals())
print(json.dumps(_asn_profile({'asn':'64503'},previous_queried=False)))`,
    {},
  );
  assert.deepEqual(response.body.selected_asn, expected);
  assert.equal(response.body.feature_asn_count, 0);
  assert.equal(response.body.latest_observation, null);
  assert.deepEqual(response.body.update_rankings, []);
  assert.equal(world.profiles.length, 0);
  const other = worldResponse(
    new URL(
      'http://fixture/api/v1/features/ases/overview?asn=64500&start_time=2026-03-01+08:00:00&end_time=2026-03-01+08:30:00',
    ),
    world,
  );
  assert.equal(other.body.selected_asn.announce, 60);
});

test('旧 ASN 模拟响应与后端实际参数解析、分页和 DataFrame 格式化一致', () => {
  const world = makeWorld({ caseId: 'C45' });
  const queries = [
    { asn: '64501' },
    { asn: '64500' },
    { asn: 'AS64501' },
    {},
    { country: '不存在' },
    { asn: '64501', country: '不存在' },
    { page_num: '999' },
    { asn: '64501', page_num: '0', page_size: '999' },
    { asn: '64501', end_time: '2026-03-01 08:00:00' },
  ];
  const inputs = queries.map((q) => ({
    start_time: '2026-03-01 08:00:00',
    end_time: '2026-03-01 08:30:00',
    ...q,
  }));
  const expected = python(
    `import ast,json,sys,datetime,types,warnings,traceback
import pandas as pd
warnings.filterwarnings('ignore')
x=json.load(sys.stdin); w=x['world']
def load(path,names):
 tree=ast.parse(open(path).read())
 exec(compile(ast.Module(body=[n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name in names],type_ignores=[]),path,'exec'),globals())
conn_11=None; BIG_COUNTRY={}; FEATURE_OTHER_TABLE='synthetic'; SOURCE='r'
as_info={e['asn']:{'as_name':e['as_name'],'as_country_cn':e['country'],'org_name_cn':e['org_name']} for e in w['legacyAsDirectory']}
data_loader=types.SimpleNamespace(ensure_core_data_loaded=lambda:None,ases_1000=pd.DataFrame([{'asn':e['asn'],'as_country_cn':e['country']} for e in w['legacyAsDirectory']]))
def select_as_list_feature_db(conn,groups,start,end,source):
 selected=[a for group in groups.values() for a in group]
 if any(a in w['legacyAsReadFailures'] for a in selected): return pd.DataFrame()
 rows=[]
 for raw in w['legacyAsRows']:
  p=dict(raw); p['t']=(datetime.datetime.fromisoformat(p['t'].replace('Z','+00:00'))+datetime.timedelta(hours=8)).strftime('%Y-%m-%d %H:%M:%S')
  if p['asn'] in selected and start<=p['t']<end: rows.append(p)
 return pd.DataFrame(rows)
load('backend/utils/get_event.py',{'get_as_features_list'})
load('backend/services/features_service.py',{'_parse_datetime_range','_parse_page_num','_parse_page_size','get_as_feature_series'})
print(json.dumps([get_as_feature_series(**q) for q in x['queries']]))`,
    { world, queries: inputs },
    true,
  );
  inputs.forEach((q, i) =>
    assert.deepEqual(
      worldResponse(new URL('http://fixture/api/v1/features/ases?' + new URLSearchParams(q)), world)
        .body,
      expected[i],
      JSON.stringify(q),
    ),
  );
});

test('历史概况和 ASN 名单对照后端真实读模型的投影、过滤与分页', () => {
  const world = makeWorld({ caseId: 'C36' }),
    base = 'http://fixture/api/v2/country-outages/synthetic-incident/';
  const overview = worldResponse(new URL(base + 'overview'), world).body;
  const queries = [
    {},
    { classification: 'affected' },
    { classification: 'route_interrupted' },
    { query: 'AS64502' },
    { query: '不存在' },
    { sort: 'asn_asc', page: '999', page_size: '1' },
    { page: '-1', page_size: '999' },
    { page: 'bad', page_size: 'bad' },
  ];
  const expected = python(
    `import json,sys,runpy
x=json.load(sys.stdin); w=x['world']; visible=x['overview']
m=runpy.run_path('backend/services/country_outage_general_read_model.py')
r=object.__new__(m['CountryOutageGeneralReadModelRuntime'])
event={**visible,'event_read_model_id':'synthetic-model'}
r._event=lambda incident,publication:event
source={**w['historicalOverview'],**visible['event'],'final_values':w['historicalOverview']['current'],'capabilities':visible['capabilities'],'schema_version':m['OVERVIEW_ARTIFACT_SCHEMA'],'event_read_model_id':event['event_read_model_id'],'publication_id':event['publication_id']}
source['content_sha256']=m['_content_sha'](source)
r._object=lambda event,kind:source
r._rows=lambda event,kind:[{**p,'schema_version':m['ASN_ROW_SCHEMA'],'event_read_model_id':event['event_read_model_id'],'publication_id':event['publication_id']} for p in w['historicalAsns']]
def positive(value,default):
 try:return max(1,int(value))
 except (TypeError,ValueError):return default
answers=[]
for q in x['queries']:
 answers.append(r.affected_asns('synthetic-incident',None,page=positive(q.get('page'),1),page_size=positive(q.get('page_size'),60),query=q.get('query',''),classification=q.get('classification','all'),sort=q.get('sort','default')))
print(json.dumps({'overview':r.overview('synthetic-incident',None),'asns':answers}))`,
    { world, overview, queries },
  );
  assert.deepEqual(overview, expected.overview);
  queries.forEach((q, i) =>
    assert.deepEqual(
      worldResponse(new URL(base + 'asns?' + new URLSearchParams(q)), world).body,
      expected.asns[i],
      JSON.stringify(q),
    ),
  );
  for (const q of [
    { page: 'bad', page_size: 'bad' },
    { page: '-1', page_size: '999' },
  ]) {
    const result = worldResponse(
      new URL(base + 'path-downstreams?' + new URLSearchParams(q)),
      world,
    ).body;
    assert.equal(result.page, 1);
    assert.equal(result.page_size, 60);
    assert.equal(result.items.length, 1);
  }
});
